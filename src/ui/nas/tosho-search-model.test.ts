import { describe, expect, it } from 'vitest';
import type { ToshoSearchResult } from '@seikou/nas/nas-api';
import { defaultQuery, fileLabel, placeTrackName, releaseDate, releaseLabel, sameTrack, sortTracks, trackLabel, episodeParts, setTracks } from './tosho-search-model';

const release = (seadex: ToshoSearchResult['seadex']): ToshoSearchResult => ({ id: 1, title: '[GroupA] Starfall Wanderer (BD 1080p)', date: 1_700_000_000, seadex });

describe('tosho search model', () => {
  it('badges a release by its SeaDex rank', () => {
    expect(releaseLabel(release('best'))).toEqual({ text: '[GroupA] Starfall Wanderer (BD 1080p)', badge: 'SeaDex best' });
    expect(releaseLabel(release('web')).badge).toBe('SeaDex');
    expect(releaseLabel(release('other')).badge).toBe('SeaDex');
    expect(releaseLabel(release(null)).badge).toBeNull();
  });

  it('dates a release by its day', () => {
    expect(releaseDate(release(null))).toBe('2023-11-14');
  });

  it('puts English tracks first, then by language name, then by track', () => {
    const tracks = [
      { track: 3, language: 'spa', name: 'Completo' },
      { track: 2, language: 'eng', name: 'Signs' },
      { track: 4, language: 'fre', name: 'Complet' },
      { track: 0, language: 'eng', name: 'Full' },
      { track: 1, language: 'en', name: 'Honorifics' },
    ];
    expect(sortTracks(tracks).map((t) => t.track)).toEqual([0, 1, 2, 4, 3]);
    expect(tracks[0]!.track).toBe(3); // a copy, not sorted in place
  });

  it('labels tracks and files', () => {
    expect(trackLabel({ track: 0, language: 'eng', name: 'Full' })).toBe('English · Full');
    expect(trackLabel({ track: 0, language: 'eng', name: '' })).toBe('English');
    expect(trackLabel({ track: 0, language: '', name: 'Full' })).toBe('Full');
    expect(fileLabel({ id: 1, name: 'a.mkv', episode: 5, tracks: [] })).toBe('Episode 5');
    expect(fileLabel({ id: 1, name: 'a.mkv', episode: null, tracks: [] })).toBe('a.mkv');
  });

  it("keeps a track's listed name for a place, clipped to what the NAS takes, and finds the track again by it", () => {
    expect(placeTrackName('Full')).toBe('Full');
    expect(placeTrackName('x'.repeat(300))).toBe('x'.repeat(256));
    expect(sameTrack({ track: 3, language: 'eng', name: '' }, '')).toBe(true);
    expect(sameTrack({ track: 3, language: 'eng', name: 'x'.repeat(300) }, 'x'.repeat(256))).toBe(true);
    expect(sameTrack({ track: 3, language: 'eng', name: 'Signs' }, 'Full')).toBe(false);
  });

  it("searches by the title's name, else the disc's name without its tags", () => {
    expect(defaultQuery('Starfall Wanderer', '[250226] SW_DISC1')).toBe('Starfall Wanderer');
    expect(defaultQuery(null, '[250226] Starfall_Wanderer (Disc 1)')).toBe('Starfall Wanderer');
    expect(defaultQuery('  ', 'Starfall Wanderer')).toBe('Starfall Wanderer');
    expect(defaultQuery(null, '[only tags]')).toBe('[only tags]');
  });
});

describe('a playlist of several episodes', () => {
  const MIN = 60_000_000;
  const file = (id: number, episode: number | null, names: string[] = ['Full', 'Signs']) => ({ id, name: `e${id}.mkv`, episode, tracks: names.map((name, track) => ({ track, language: 'eng', name })) });

  it('cuts it into its episodes, and not when it is one episode or one in halves', () => {
    expect(episodeParts([0, 24 * MIN, 48 * MIN], 72 * MIN)).toEqual([{ fromMs: 0, toMs: 1_440_000 }, { fromMs: 1_440_000, toMs: 2_880_000 }, { fromMs: 2_880_000, toMs: 4_320_000 }]);
    expect(episodeParts([0], 24 * MIN)).toBeNull();
    expect(episodeParts([], 24 * MIN)).toBeNull();
    expect(episodeParts([0, 11 * MIN], 24 * MIN)).toBeNull();
  });

  it("takes the picked file as the episode playing and the release's neighbours for the others", () => {
    const parts = episodeParts([0, 24 * MIN, 48 * MIN], 72 * MIN)!;
    const files = [file(11, 4), file(12, 5), file(13, 6, ['Signs', 'Full']), file(14, 7)];
    expect(setTracks(files, files[1]!, files[1]!.tracks[0]!, parts, 30 * MIN)).toEqual([{ fileId: 11, track: 0 }, { fileId: 12, track: 0 }, { fileId: 13, track: 1 }]);
    expect(setTracks(files, files[0]!, files[0]!.tracks[1]!, parts, 0)).toEqual([{ fileId: 11, track: 1 }, { fileId: 12, track: 1 }, { fileId: 13, track: 0 }]);
  });

  it("counts from the file the NAS matched to the first episode, whichever file was picked and wherever the playlist is", () => {
    const parts = episodeParts([0, 24 * MIN, 48 * MIN], 72 * MIN)!;
    const files = [file(11, 4), file(12, 5), file(13, 6, ['Signs', 'Full']), file(14, 7)];
    const want = [{ fileId: 11, track: 0 }, { fileId: 12, track: 0 }, { fileId: 13, track: 1 }];
    // the third episode is on screen and the first episode's file is picked: no episode is two off
    expect(setTracks(files, files[0]!, files[0]!.tracks[0]!, parts, 50 * MIN, files[0]!)).toEqual(want);
    expect(setTracks(files, files[2]!, files[2]!.tracks[1]!, parts, 0, files[0]!)).toEqual(want);
    // a picked file outside the playlist's episodes only names the track
    expect(setTracks(files, files[3]!, files[3]!.tracks[0]!, parts, 0, files[0]!)).toEqual(want);
  });

  it('leaves an episode out when the release has no file or no such track for it, and gives up on a file with no number', () => {
    const parts = episodeParts([0, 24 * MIN, 48 * MIN], 72 * MIN)!;
    const files = [file(11, 4), file(12, 5, ['Signs'])];
    expect(setTracks(files, files[0]!, files[0]!.tracks[0]!, parts, 0)).toEqual([{ fileId: 11, track: 0 }, null, null]);
    const film = file(20, null);
    expect(setTracks([film], film, film.tracks[0]!, parts, 0)).toBeNull();
  });
});
