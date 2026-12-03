// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { Mpls, StreamEntry } from '@seikou/bdmv/mpls-parser';
import { CodingType } from '@seikou/bdmv/stream-types';
import type { DiscModel } from '../disc/open-disc';
import { PSR, RegisterFile } from '../hdmv/registers';
import { updateClipPsrs, updatePlaylistPsrs, type PlaybackPsrContext } from './playback-psrs';
import { chooseAudioStream, selectAudioStream, selectSubtitleStream, type StreamRules } from './stream-procedures';
import { langToUint32 } from './stream-psrs';

const entry = (codingType: number, lang: string, extra: Partial<StreamEntry> = {}): StreamEntry => ({
  pid: 0x1100, codingType, format: 3, rate: 1, lang, charCode: 0, subPath: false, streamType: 1, subPathId: 0, subClipId: 0, ...extra,
});
const SURROUND = { format: 6 };
const DTS_EXPRESS = 0xa2; // a codec the rules below call unplayable

const rules = (subtitleDisplay: 'auto' | 'disc' = 'auto'): StreamRules => ({
  playableAudio: (e) => !e.subPath && e.codingType !== DTS_EXPRESS,
  playableSubtitle: (e) => e.streamType !== 2,
  subtitleDisplay,
});

/** Registers with a preferred audio and subtitle language and a stereo or surround output for every codec. */
function regs(opts: { audio?: string; subtitle?: string; surround?: boolean } = {}): RegisterFile {
  const r = new RegisterFile();
  if (opts.audio) r.psrSettingWrite(PSR.AUDIO_LANG, langToUint32(opts.audio));
  if (opts.subtitle) r.psrSettingWrite(PSR.PG_AND_SUB_LANG, langToUint32(opts.subtitle));
  r.psrSettingWrite(PSR.AUDIO_CAP, opts.surround ? 0xaaaa : 0x5555);
  return r;
}

describe('the audio stream procedure', () => {
  const audio = [
    entry(CodingType.AC3, 'eng'),
    entry(CodingType.AC3, 'jpn'),
    entry(CodingType.DTSHD_MASTER, 'jpn', SURROUND),
    entry(CodingType.DTSHD_MASTER, 'eng', SURROUND),
  ];

  it('prefers language and surround, then language, then surround, then the first playable', () => {
    expect(chooseAudioStream(regs({ audio: 'jpn', surround: true }), audio, rules())).toBe(3);
    expect(chooseAudioStream(regs({ audio: 'jpn' }), audio, rules())).toBe(2); // a stereo output: surround counts for nothing
    expect(chooseAudioStream(regs({ audio: 'fre', surround: true }), audio, rules())).toBe(3);
    expect(chooseAudioStream(regs({ audio: 'fre' }), audio, rules())).toBe(1);
    // no preferred language: the disc's first stream, never a surround dub over a stereo original
    expect(chooseAudioStream(regs({ surround: true }), audio, rules())).toBe(1);
  });

  it('never chooses a stream the player cannot play, and says so when there is none', () => {
    const mixed = [entry(DTS_EXPRESS, 'jpn'), entry(CodingType.AC3, 'jpn', { subPath: true, streamType: 2 }), entry(CodingType.LPCM, 'eng')];
    expect(chooseAudioStream(regs({ audio: 'jpn' }), mixed, rules())).toBe(3);
    const r = regs({ audio: 'jpn' });
    selectAudioStream(r, [entry(DTS_EXPRESS, 'jpn')], rules());
    expect(r.psrRead(PSR.PRIMARY_AUDIO_ID)).toBe(0xff);
  });

  it('counts a lossless stream as surround where only its core plays in surround', () => {
    const r = regs({ audio: 'eng' });
    r.psrSettingWrite(PSR.AUDIO_CAP, 0x2000 | 0x0200); // Dolby Digital and the DTS core in surround; no MLP, no DTS-HD extension
    expect(chooseAudioStream(r, [entry(CodingType.AC3, 'eng'), entry(CodingType.TRUEHD, 'eng', SURROUND)], rules())).toBe(2);
    expect(chooseAudioStream(r, [entry(CodingType.DTS, 'eng'), entry(CodingType.DTSHD, 'eng', SURROUND)], rules())).toBe(2);
    expect(chooseAudioStream(r, [entry(CodingType.AC3, 'eng'), entry(CodingType.LPCM, 'eng', SURROUND)], rules())).toBe(1); // no surround LPCM
  });

  it('keeps a register that names a playable stream, and replaces any other', () => {
    const r = regs({ audio: 'jpn' });
    r.psrWrite(PSR.PRIMARY_AUDIO_ID, 4);
    selectAudioStream(r, audio, rules());
    expect(r.psrRead(PSR.PRIMARY_AUDIO_ID)).toBe(4); // not the preferred language, but valid: kept
    selectAudioStream(r, audio.slice(0, 2), rules());
    expect(r.psrRead(PSR.PRIMARY_AUDIO_ID)).toBe(2); // the play item has two streams
    r.psrWrite(PSR.PRIMARY_AUDIO_ID, 1);
    selectAudioStream(r, [entry(DTS_EXPRESS, 'eng'), entry(CodingType.AC3, 'eng')], rules());
    expect(r.psrRead(PSR.PRIMARY_AUDIO_ID)).toBe(2); // in the table, but not playable
    selectAudioStream(r, [], rules());
    expect(r.psrRead(PSR.PRIMARY_AUDIO_ID)).toBe(2); // an empty table changes nothing
  });
});

describe('the subtitle stream procedure', () => {
  const audio = [entry(CodingType.AC3, 'jpn'), entry(CodingType.AC3, 'eng')];
  const pg = [entry(CodingType.PG, 'jpn'), entry(CodingType.PG, 'eng', { streamType: 2, subPath: true }), entry(CodingType.TEXT_SUBTITLE, 'eng'), entry(CodingType.PG, 'eng')];
  const psr2 = (r: RegisterFile): { stream: number; shown: boolean } => ({ stream: r.psrRead(PSR.PG_STREAM) & 0xfff, shown: r.psrRead(PSR.PG_STREAM) >>> 31 === 1 });

  it('chooses the first stream it can show in the language, PG and text alike, else the first it can show', () => {
    const r = regs({ subtitle: 'eng' });
    selectSubtitleStream(r, pg, audio, rules('disc'), true);
    expect(psr2(r)).toEqual({ stream: 3, shown: false });
    const none = regs({ subtitle: 'fre' });
    selectSubtitleStream(none, pg, audio, rules('disc'), true);
    expect(psr2(none).stream).toBe(1);
    const unshowable = regs({ subtitle: 'eng' });
    selectSubtitleStream(unshowable, [pg[1]!], audio, rules(), true);
    expect(psr2(unshowable).stream).toBe(0xfff);
  });

  it('keeps a stream the disc or the viewer chose, with its display flag', () => {
    const r = regs({ subtitle: 'eng' });
    r.psrWrite(PSR.PG_STREAM, (0x80000000 | 1) >>> 0);
    selectSubtitleStream(r, pg, audio, rules(), true);
    expect(psr2(r)).toEqual({ stream: 1, shown: true });
    r.psrWrite(PSR.PG_STREAM, 2); // in the table, but not one the player shows
    selectSubtitleStream(r, pg, audio, rules('disc'), false);
    expect(psr2(r).stream).toBe(3);
  });

  it('shows a chosen stream as the Auto setting says, at a playlist start only', () => {
    const shown = regs({ subtitle: 'eng' });
    shown.psrWrite(PSR.PRIMARY_AUDIO_ID, 1); // Japanese sound
    selectSubtitleStream(shown, pg, audio, rules(), true);
    expect(psr2(shown)).toEqual({ stream: 3, shown: true });

    const sameLanguage = regs({ subtitle: 'eng' });
    sameLanguage.psrWrite(PSR.PRIMARY_AUDIO_ID, 2); // English sound
    sameLanguage.psrWriteBits(PSR.PG_STREAM, 0x80000000, 0x80000000);
    selectSubtitleStream(sameLanguage, pg, audio, rules(), true);
    expect(psr2(sameLanguage)).toEqual({ stream: 3, shown: false });

    const otherLanguage = regs({ subtitle: 'fre' });
    otherLanguage.psrWrite(PSR.PRIMARY_AUDIO_ID, 1);
    selectSubtitleStream(otherLanguage, pg, audio, rules(), true);
    expect(psr2(otherLanguage)).toEqual({ stream: 1, shown: false }); // not the language asked for

    const later = regs({ subtitle: 'eng' });
    later.psrWrite(PSR.PRIMARY_AUDIO_ID, 1);
    selectSubtitleStream(later, pg, audio, rules(), false); // a later play item
    expect(psr2(later)).toEqual({ stream: 3, shown: false });

    const noPreference = regs();
    noPreference.psrWriteBits(PSR.PG_STREAM, 0x80000000, 0x80000000);
    selectSubtitleStream(noPreference, pg, audio, rules(), true);
    expect(psr2(noPreference)).toEqual({ stream: 1, shown: true }); // nothing to go by: the flag is left alone
  });
});

describe('the register updates of a title with a program', () => {
  const item = (audio: StreamEntry[], pg: StreamEntry[]) => ({ inTime: 0, outTime: 90_000, stn: { audio, pg, ig: [] } });
  const playlist = {
    playItems: [
      item([entry(CodingType.AC3, 'jpn'), entry(CodingType.AC3, 'eng')], [entry(CodingType.PG, 'jpn'), entry(CodingType.PG, 'eng')]),
      item([entry(CodingType.AC3, 'jpn')], [entry(CodingType.PG, 'eng')]),
    ],
    marks: [],
  } as unknown as Mpls;
  const context = (r: RegisterFile, withRules: boolean): PlaybackPsrContext => ({
    regs: r, disc: {} as DiscModel, playlist, geometry: [], titleType: 'hdmv', ...(withRules ? { rules: rules() } : {}),
  });

  it('run the procedures as the playlist starts and at each play item, the display setting at the start only', () => {
    const r = regs({ audio: 'eng', subtitle: 'eng' });
    updatePlaylistPsrs(context(r, true), '00001', 0);
    updateClipPsrs(context(r, true), playlist, 0);
    expect(r.psrRead(PSR.PRIMARY_AUDIO_ID)).toBe(2);
    expect(r.psrRead(PSR.PG_STREAM) >>> 0).toBe(0x0fff0002); // English sound: English subtitles stay off
    updateClipPsrs(context(r, true), playlist, 1); // one audio stream, one subtitle stream
    expect(r.psrRead(PSR.PRIMARY_AUDIO_ID)).toBe(1);
    expect(r.psrRead(PSR.PG_STREAM) >>> 0).toBe(0x0fff0001); // Japanese sound now, but the flag is the start's
  });

  it("keep libbluray's choice without rules: nothing as an HDMV playlist opens, the language match at its clip", () => {
    const r = regs({ audio: 'eng', subtitle: 'eng' });
    const before = r.psrRead(PSR.PRIMARY_AUDIO_ID);
    updatePlaylistPsrs(context(r, false), '00001', 0);
    expect(r.psrRead(PSR.PRIMARY_AUDIO_ID)).toBe(before);
    updateClipPsrs(context(r, false), playlist, 0);
    expect(r.psrRead(PSR.PRIMARY_AUDIO_ID)).toBe(2);
    expect(r.psrRead(PSR.PG_STREAM) >>> 0).toBe(0x0fff0002);
  });
});
