// SPDX-License-Identifier: LGPL-3.0-or-later
/*
 * disc-textst: a TextST and sub-path PG test disc (spec docs/superpowers/specs/2026-11-24-textst-design.md §6).
 *
 * Main path: playlist 00000, play item 1 of clip 00000 (20 s of H.264 and LPCM, 24 fps), play item 2 of clip 00001 (10 s),
 * so playlist time runs 0 to 30 s. Every PTS in the sub-path clips is in the main clips' time base (CLIP_START_PTS plus the
 * playlist second), because a sub-path is synchronous with the main path; a sub play item runs over 30 s of it.
 *
 * STN PG list (subtitle streams selectable as PG 1..6):
 *   1 PG eng, in the main mux (PID 0x1200 of clip 00000)
 *   2 PG eng, sub-path 2 (type 5), clip 00010, PID 0x1200: the same display sets as #1 (same PTS, same objects)
 *   3 TextST eng, sub-path 0 (type 4), clip 00011, UTF-8
 *   4 TextST fra, sub-path 1 (type 4), clip 00012, UTF-8
 *   5 TextST jpn, sub-path 3 (type 4), clip 00013, Shift-JIS (char code 3)
 *   6 TextST eng, sub-path 4 (type 4), clip 00014, UTF-16BE (char code 2)
 * TextST clips carry PID 0x1800 (PES stream id 0xBF, no header extension) with PAT and PMT, as on a real disc; their CLPI has
 * application_type 6 and names font 00000. BDMV/AUXDATA/00000.otf is Source Sans 3 Regular (SIL OFL 1.1, from
 * fixtures/bdj-fonts/, licence in the disc's LICENSE-SourceSans3.md).
 *
 * No Node API encodes Shift-JIS and no font in the repository has CJK glyphs, so the Shift-JIS stream draws Greek text and
 * the UTF-16BE stream Cyrillic text, both written as those encodings' bytes; the font covers all of them.
 *
 * Dialogs of clip 00011 (seconds of playlist time; region style 0 is bottom, centred; style 1 is top, left):
 *   #  from   to    what
 *   0  1.0    3.0   plain text; outline thin (1)
 *   1  3.5    5.5   two lines, "Ça va" (non-ASCII); outline medium (2)
 *   2  6.0    7.0   inline font size 54, colour yellow, bold; outline thick (3)
 *   3  7.5    8.5   inline italic
 *   4  9.0    10.0  two regions (style 0 and style 1)
 *   5  10.5   12.0  forced_on_flag, style 1
 *   6  12.0   13.5  continuous_present_flag (joins #5), forced_on_flag, style 1
 *   7  14.0   14.5  palette update (fade step 1: entry 1 at alpha 200)
 *   8  14.5   15.0  palette update (alpha 128), continuous
 *   9  15.0   15.5  palette update (alpha 56), continuous
 *   10 16.0   19.0  long dialog, two lines (a seek target)
 *   11 21.0   22.0  inside play item 2
 * Clips 00012 to 00014 repeat dialogs 0, 1, 5, 10 and 11 in their own encodings and language. Clip 00012's style has two
 * user styles (0: font size +12, 1: region vertical position -100) and player_style_flag set.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CodingType } from '@seikou/bdmv/stream-types';
import { asm, buildMovieObjects, imm } from '../tests/helpers/hdmv-builders';
import { buildClpi, buildMpls, type StreamSpec } from '../tests/helpers/bdmv-builders';
import { clearSegments, subtitleSegments } from '../tests/helpers/pg-builders';
import { CLIP_START_PTS, AUDIO_PID, VIDEO_PID, buildSyntheticDisc, lpcmStream, type SyntheticPgStream } from '../tests/helpers/synthetic-disc';
import { muxM2ts, type MuxUnit } from '../tests/helpers/ts-muxer';
import {
  dialogPresentationSegment, dialogStyleSegment, textStPes, type DialogElemSpec, type DialogPresentationSpec, type DialogRegionSpec,
  type TextStPaletteSpec, type TextStRegionStyleSpec, type TextStUserStyleSpec,
} from '../tests/helpers/textst-builders';
import { writeFixture } from './fixture-dir';
import { encodeTestVideo } from './x264';

const outDir = process.argv[2];
if (!outDir) {
  console.error('usage: tsx scripts/make-textst-disc.ts <outDir>');
  process.exit(1);
}

const MAIN_SECONDS = 20;
const SECOND_SECONDS = 10;
const TOTAL_SECONDS = MAIN_SECONDS + SECOND_SECONDS;
const TEXTST_PID = 0x1800;
const PG_PID = 0x1200;
const ptsAt = (seconds: number): number => CLIP_START_PTS + Math.round(seconds * 90_000);

// ---- PG: the same display sets in the main mux and in the sub-path clip ------------------------------------------

function line(from: number, to: number, opts: { x: number; y: number; w: number; h: number; forced?: boolean; objectId: number; n: number }) {
  const at = (seconds: number, segments: Uint8Array[]) => segments.map((payload) => ({ pts: ptsAt(seconds), payload }));
  return [
    ...at(from, subtitleSegments({ objectId: opts.objectId, x: opts.x, y: opts.y, w: opts.w, h: opts.h, forced: opts.forced, compositionNumber: opts.n })),
    ...at(to, clearSegments(opts.n + 1)),
  ];
}
const pgUnits = [
  ...line(1, 3, { x: 400, y: 900, w: 120, h: 40, objectId: 0, n: 0 }),
  ...line(4, 6, { x: 600, y: 120, w: 200, h: 24, objectId: 1, n: 2, forced: true }),
  ...line(8, 10, { x: 420, y: 880, w: 160, h: 48, objectId: 2, n: 4 }),
  ...line(16, 19, { x: 500, y: 860, w: 220, h: 56, objectId: 0, n: 6 }),
];
const pgStreams: SyntheticPgStream[] = [{ pid: PG_PID, lang: 'eng', units: pgUnits }];

// ---- TextST text and encodings ----------------------------------------------------------------------------------

type Encoding = 'utf8' | 'utf16be' | 'sjis';
const CHAR_CODE: Record<Encoding, number> = { utf8: 1, utf16be: 2, sjis: 3 };

/** Shift-JIS bytes of each Greek and Cyrillic letter (and of plain ASCII), found by decoding the code points Node can. */
const sjisBytes = (() => {
  const map = new Map<string, number[]>();
  const dec = new TextDecoder('shift_jis');
  for (let lead = 0x81; lead <= 0x84; lead++) {
    for (let trail = 0x40; trail <= 0xfc; trail++) {
      if (trail === 0x7f) continue;
      const ch = dec.decode(Uint8Array.of(lead, trail));
      if (ch.length === 1 && ch !== '�' && !map.has(ch)) map.set(ch, [lead, trail]);
    }
  }
  return map;
})();

function encode(text: string, enc: Encoding): Uint8Array {
  if (enc === 'utf8') return new TextEncoder().encode(text);
  const out: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (enc === 'utf16be') out.push(cp >> 8, cp & 0xff);
    else if (cp < 0x80) out.push(cp);
    else {
      const b = sjisBytes.get(ch);
      if (!b) throw new Error(`no Shift-JIS bytes for ${ch}`);
      out.push(...b);
    }
  }
  return Uint8Array.from(out);
}

/** Round-trip check, so a wrong byte pair is a build failure and not a silent glyph. */
function checkEncoding(text: string, enc: Encoding): void {
  const label = enc === 'utf8' ? 'utf-8' : enc === 'utf16be' ? 'utf-16be' : 'shift_jis';
  if (new TextDecoder(label).decode(encode(text, enc)) !== text) throw new Error(`${enc} round trip failed for ${text}`);
}

interface Texts { en: string[]; fr: string[]; el: string[]; ru: string[] }
interface DialogDef {
  from: number;
  to: number;
  texts: Texts;
  /** Elements placed before the text. */
  lead?: DialogElemSpec[];
  style?: number;
  forced?: boolean;
  continuous?: boolean;
  fade?: number;
  /** A second region (style 1) with these texts. */
  second?: Texts;
}

const T = (en: string[], fr: string[], el: string[], ru: string[]): Texts => ({ en, fr, el, ru });
const outline = (n: number): DialogElemSpec => ({ type: 'fontStyle', outlineBorder: true, outlineColor: 2, outlineThickness: n });

const DIALOGS: DialogDef[] = [
  { from: 1, to: 3, lead: [outline(1)], texts: T(['Plain subtitle text'], ['Texte simple'], ['Απλο κειμενο'], ['Простой текст']) },
  { from: 3.5, to: 5.5, lead: [outline(2)], texts: T(['Ça va? First line', 'Second line'], ['Ça va ? Première ligne', 'Deuxième ligne'], ['Καλημερα', 'Δευτερη γραμμη'], ['Привет', 'Вторая строка']) },
  {
    from: 6, to: 7,
    lead: [{ type: 'fontSize', size: 54 }, { type: 'fontColor', color: 3 }, { type: 'fontStyle', bold: true, outlineBorder: true, outlineColor: 2, outlineThickness: 3 }],
    texts: T(['Big bold yellow'], ['Gros jaune gras'], ['Μεγαλο κιτρινο'], ['Большой желтый']),
  },
  { from: 7.5, to: 8.5, lead: [{ type: 'fontStyle', italic: true, outlineColor: 2, outlineThickness: 0 }], texts: T(['Italic text'], ['Texte italique'], ['Πλαγιο κειμενο'], ['Курсивный текст']) },
  {
    from: 9, to: 10, texts: T(['Lower region'], ['Zone basse'], ['Κατω περιοχη'], ['Нижняя область']),
    second: T(['Upper region'], ['Zone haute'], ['Ανω περιοχη'], ['Верхняя область']),
  },
  { from: 10.5, to: 12, style: 1, forced: true, texts: T(['Forced sign caption'], ['Panneau forcé'], ['Αναγκαστικη λεζαντα'], ['Принудительная надпись']) },
  { from: 12, to: 13.5, style: 1, forced: true, continuous: true, texts: T(['Forced sign caption'], ['Panneau forcé'], ['Αναγκαστικη λεζαντα'], ['Принудительная надпись']) },
  { from: 14, to: 14.5, fade: 200, texts: T(['Fading out'], ['Disparition'], ['Εξασθενιση'], ['Затухание']) },
  { from: 14.5, to: 15, fade: 128, continuous: true, texts: T(['Fading out'], ['Disparition'], ['Εξασθενιση'], ['Затухание']) },
  { from: 15, to: 15.5, fade: 56, continuous: true, texts: T(['Fading out'], ['Disparition'], ['Εξασθενιση'], ['Затухание']) },
  { from: 16, to: 19, lead: [outline(2)], texts: T(['A long dialog to seek into', 'it lasts three seconds'], ['Un long dialogue pour la recherche', 'trois secondes'], ['Ενασ μακρυσ διαλογοσ', 'τρια δευτερολεπτα'], ['Длинный диалог для перемотки', 'три секунды']) },
  { from: 21, to: 22, texts: T(['Inside play item two'], ['Dans le second élément'], ['Μεσα στο δευτερο στοιχειο'], ['Внутри второго элемента']) },
];

const PALETTE: TextStPaletteSpec[] = [
  { id: 0, y: 16, cr: 128, cb: 128, t: 0 }, // transparent
  { id: 1, y: 235, cr: 128, cb: 128, t: 255 }, // white
  { id: 2, y: 16, cr: 128, cb: 128, t: 255 }, // black
  { id: 3, y: 210, cr: 146, cb: 16, t: 255 }, // yellow
  { id: 4, y: 81, cr: 240, cb: 90, t: 255 }, // red
];

const REGION_STYLES: TextStRegionStyleSpec[] = [
  {
    id: 0, region: { xpos: 160, ypos: 840, width: 1600, height: 200 }, textBox: { xpos: 0, ypos: 0, width: 1600, height: 200 },
    textHalign: 2, textValign: 3, lineSpace: 56, fontSize: 40, fontColor: 1, outlineColor: 2, outlineThickness: 1, backgroundColor: 0,
  },
  {
    id: 1, region: { xpos: 160, ypos: 100, width: 1600, height: 140 }, textBox: { xpos: 0, ypos: 0, width: 1600, height: 140 },
    textHalign: 1, textValign: 1, lineSpace: 56, fontSize: 40, fontColor: 4, outlineColor: 2, outlineThickness: 1, backgroundColor: 0,
  },
];

const USER_STYLES: TextStUserStyleSpec[] = [{ id: 0, fontSize: 12 }, { id: 1, regionVpos: -100 }];

function textElems(lines: string[], enc: Encoding): DialogElemSpec[] {
  const out: DialogElemSpec[] = [];
  lines.forEach((l, i) => {
    if (i > 0) out.push({ type: 'newline' });
    checkEncoding(l, enc);
    out.push({ type: 'string', bytes: encode(l, enc) });
  });
  return out;
}

interface TextStClipDef { clipId: string; lang: string; enc: Encoding; pick: keyof Texts; subset?: number[]; userStyles?: boolean }

const TEXTST_CLIPS: TextStClipDef[] = [
  { clipId: '00011', lang: 'eng', enc: 'utf8', pick: 'en' },
  { clipId: '00012', lang: 'fra', enc: 'utf8', pick: 'fr', subset: [0, 1, 5, 10, 11], userStyles: true },
  { clipId: '00013', lang: 'jpn', enc: 'sjis', pick: 'el', subset: [0, 1, 5, 10, 11] },
  { clipId: '00014', lang: 'eng', enc: 'utf16be', pick: 'ru', subset: [0, 1, 5, 10, 11] },
];

/** The m2ts of one TextST clip: PAT, PMT, the dialog style, then each dialog presentation, all on PID 0x1800. */
function textStClip(def: TextStClipDef): { m2ts: Uint8Array<ArrayBuffer>; dialogs: number } {
  const chosen = (def.subset ?? DIALOGS.map((_, i) => i)).map((i) => DIALOGS[i]!);
  const raw = (pid: number, bytes: Uint8Array): MuxUnit => ({ pid, streamId: 0, pts: 0, payload: new Uint8Array(0), raw: bytes });
  const units: MuxUnit[] = [raw(0, psi(patSection())), raw(0x100, psi(pmtSection()))];
  units.push(raw(TEXTST_PID, textStPes(dialogStyleSegment({
    playerStyleFlag: def.userStyles, regionStyles: REGION_STYLES, userStyles: def.userStyles ? USER_STYLES : [], palette: PALETTE, totalDialog: chosen.length,
  }))));
  for (const d of chosen) {
    const regions: DialogRegionSpec[] = [{
      continuousPresent: d.continuous, forcedOn: d.forced, regionStyleIdRef: d.style ?? 0, elems: [...(d.lead ?? []), ...textElems(d.texts[def.pick], def.enc)],
    }];
    if (d.second) regions.push({ regionStyleIdRef: 1, elems: textElems(d.second[def.pick], def.enc) });
    const spec: DialogPresentationSpec = { startPts: ptsAt(d.from), endPts: ptsAt(d.to), regions };
    if (d.fade !== undefined) spec.paletteUpdate = [{ id: 1, y: 235, cr: 128, cb: 128, t: d.fade }];
    units.push(raw(TEXTST_PID, textStPes(dialogPresentationSegment(spec))));
  }
  return { m2ts: muxM2ts(units).bytes, dialogs: chosen.length };
}

// ---- PSI ---------------------------------------------------------------------------------------------------------

function crc32Mpeg(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b << 24;
    for (let i = 0; i < 8; i++) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
  }
  return crc >>> 0;
}
function withCrc(body: number[]): Uint8Array {
  const crc = crc32Mpeg(Uint8Array.from(body));
  return Uint8Array.from([...body, crc >>> 24, (crc >>> 16) & 0xff, (crc >>> 8) & 0xff, crc & 0xff]);
}
/** pointer_field then the section. */
const psi = (section: Uint8Array): Uint8Array => Uint8Array.from([0, ...section]);
/** PAT: transport stream 1, program 1 on PID 0x100. */
const patSection = (): Uint8Array => withCrc([0x00, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xe0 | 0x01, 0x00]);
/** PMT: program 1, PCR on 0x1800, one stream of type 0x92 (text subtitle) on 0x1800. */
const pmtSection = (): Uint8Array =>
  withCrc([0x02, 0xb0, 18, 0, 1, 0xc1, 0, 0, 0xe0 | (TEXTST_PID >> 8), TEXTST_PID & 0xff, 0xf0, 0, 0x92, 0xe0 | (TEXTST_PID >> 8), TEXTST_PID & 0xff, 0xf0, 0]);

// ---- The disc ----------------------------------------------------------------------------------------------------

const movieObjects = buildMovieObjects([
  { cmds: [asm.playPl(imm(0))] }, // 0: First Play
  { cmds: [] }, // 1: top menu
  { cmds: [asm.playPl(imm(0))] }, // 2: title 1
]);

const frames = MAIN_SECONDS * 24;
const aus = encodeTestVideo(frames, '640x360', ['-crf', '36']);
const clip = (clipId: string, seconds: number, pg: SyntheticPgStream[]) => ({
  clipId,
  videoAus: aus.slice(0, seconds * 24),
  keyIndices: Array.from({ length: seconds }, (_, i) => i * 24),
  startPts: CLIP_START_PTS,
  audioStreams: [lpcmStream(AUDIO_PID, seconds)],
  pgStreams: pg,
});
const files = buildSyntheticDisc({
  clips: [clip('00000', MAIN_SECONDS, pgStreams), clip('00001', SECOND_SECONDS, [{ pid: PG_PID, lang: 'eng', units: [] }])],
  playlists: [{ id: '00000', clipIds: ['00000', '00001'], chapterEverySeconds: 10 }],
  movieObjects,
  index: { firstPlay: { kind: 'hdmv', movieObjectId: 0 }, topMenu: { kind: 'hdmv', movieObjectId: 1 }, titles: [{ kind: 'hdmv', movieObjectId: 2 }] },
});

const subStart = CLIP_START_PTS / 2;
const subEnd = subStart + TOTAL_SECONDS * 45_000;

// The PG sub-path clip: the same display sets, in an m2ts of its own.
files.set('BDMV/STREAM/00010.m2ts', muxM2ts(pgUnits.map((u) => ({ pid: PG_PID, streamId: 0xbd, pts: u.pts, payload: u.payload }))).bytes);
const pgSub = files.get('BDMV/STREAM/00010.m2ts')!;
files.set('BDMV/CLIPINF/00010.clpi', buildClpi({ numSourcePackets: pgSub.length / 192, streams: [{ pid: PG_PID, codingType: CodingType.PG }], presentationStart: subStart, presentationEnd: subEnd, epMaps: [] }));

for (const def of TEXTST_CLIPS) {
  const { m2ts } = textStClip(def);
  files.set(`BDMV/STREAM/${def.clipId}.m2ts`, m2ts);
  files.set(`BDMV/CLIPINF/${def.clipId}.clpi`, buildClpi({
    numSourcePackets: m2ts.length / 192, streams: [{ pid: TEXTST_PID, codingType: CodingType.TEXT_SUBTITLE }],
    presentationStart: subStart, presentationEnd: subEnd, epMaps: [], applicationType: 6, fontFiles: ['00000'],
  }));
}

// Sub-path order: 0 TextST 00011, 1 TextST 00012, 2 PG 00010, 3 TextST 00013, 4 TextST 00014.
const subPaths = [['00011', 4], ['00012', 4], ['00010', 5], ['00013', 4], ['00014', 4]].map(([clipId, type]) => ({
  type: type as number, items: [{ clipId: clipId as string, inTime: subStart, outTime: subEnd, syncPlayItemId: 0, syncPts: subStart }],
}));
const pgEntries: StreamSpec[] = [
  { pid: PG_PID, codingType: CodingType.PG, lang: 'eng' },
  { pid: PG_PID, codingType: CodingType.PG, lang: 'eng', streamType: 2, subPathId: 2, subClipId: 0 },
  ...TEXTST_CLIPS.map((def, i): StreamSpec => ({
    pid: TEXTST_PID, codingType: CodingType.TEXT_SUBTITLE, lang: def.lang, charCode: CHAR_CODE[def.enc], streamType: 2, subPathId: [0, 1, 3, 4][i]!, subClipId: 0,
  })),
];
const item = (clipId: string, seconds: number) => ({
  clipId, inTime: subStart, outTime: subStart + seconds * 45_000, connectionCondition: clipId === '00000' ? 1 : 5,
  video: [{ pid: VIDEO_PID, codingType: CodingType.AVC }], audio: [{ pid: AUDIO_PID, codingType: CodingType.LPCM }], pg: pgEntries,
});
const marks = [0, 10, 20].map((t, i) => ({ playItemRef: i < 2 ? 0 : 1, time: subStart + (i < 2 ? t : 0) * 45_000 }));
files.set('BDMV/PLAYLIST/00000.mpls', buildMpls({ playItems: [item('00000', MAIN_SECONDS), item('00001', SECOND_SECONDS)], marks, subPaths }));

files.set('BDMV/AUXDATA/00000.otf', new Uint8Array(readFileSync(fileURLToPath(new URL('../fixtures/bdj-fonts/SourceSans3-Regular.otf', import.meta.url)))));
files.set('LICENSE-SourceSans3.md', new Uint8Array(readFileSync(fileURLToPath(new URL('../fixtures/bdj-fonts/LICENSE-SourceSans3.md', import.meta.url)))));

writeFixture(outDir, files);
console.log(`wrote ${files.size} files to ${outDir}`);
