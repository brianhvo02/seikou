import { describe, expect, it } from 'vitest';
import { seriesFormat, sharperPoster, withSeriesFormats, type Entry } from './sources';

// Every URL here is made up.

const ANILIST = 'https://s4.anilist.co/file/anilistcdn/media/anime/cover';
const TMDB = 'https://image.tmdb.org/t/p';

describe('sharperPoster', () => {
  it("moves AniList's stored cover files up a size: small to medium, medium to large", () => {
    expect(sharperPoster({ small: `${ANILIST}/small/bx990001-AbCdEf.jpg`, large: `${ANILIST}/medium/bx990001-AbCdEf.jpg` })).toEqual({
      small: `${ANILIST}/medium/bx990001-AbCdEf.jpg`,
      large: `${ANILIST}/large/bx990001-AbCdEf.jpg`,
    });
  });

  it("moves TMDB's w185 and w500 to w342 and w780", () => {
    expect(sharperPoster({ small: `${TMDB}/w185/pStarfall.jpg`, large: `${TMDB}/w500/pStarfall.jpg` })).toEqual({
      small: `${TMDB}/w342/pStarfall.jpg`,
      large: `${TMDB}/w780/pStarfall.jpg`,
    });
  });

  it('leaves a poster already at the new sizes as the same object, so a second load changes nothing', () => {
    const fresh = { small: `${ANILIST}/medium/bx990001-AbCdEf.jpg`, large: `${ANILIST}/large/bx990001-AbCdEf.jpg` };
    expect(sharperPoster(fresh)).toBe(fresh);
    const tmdb = { small: `${TMDB}/w342/pStarfall.jpg`, large: `${TMDB}/w780/pStarfall.jpg` };
    expect(sharperPoster(tmdb)).toBe(tmdb);
  });

  it('leaves other hosts, and look-alike paths elsewhere in a URL, alone', () => {
    const other = { small: 'https://example.com/cover/small/x.jpg', large: `https://example.com${TMDB.slice(8)}/w500/x.jpg` };
    expect(sharperPoster(other)).toBe(other);
  });
});

describe('seriesFormat', () => {
  it('counts a full-length ONA of several episodes as TV, and nothing else', () => {
    expect(seriesFormat('ONA', 25, 24)).toBe('TV');
    expect(seriesFormat('ONA', 2, 15)).toBe('TV');
    expect(seriesFormat('ONA', 1, 24)).toBe('ONA');
    expect(seriesFormat('ONA', 12, 4)).toBe('ONA');
    expect(seriesFormat('ONA', null, 24)).toBe('ONA');
    expect(seriesFormat('ONA', 12, null)).toBe('ONA');
    expect(seriesFormat('OVA', 12, 24)).toBe('OVA');
    expect(seriesFormat('MOVIE', 1, 100)).toBe('MOVIE');
    expect(seriesFormat(null, 12, 24)).toBeNull();
  });
});

describe('withSeriesFormats', () => {
  const entry = (id: string, format: string, episodes: number, relations: Entry['relations'] = []): Entry => ({
    source: 'anilist', id, kind: 'series', format, names: { english: id, romaji: null, native: null, synonyms: [] }, animation: true,
    year: 2024, episodes, runtimeMin: 24, seasons: [], relations, poster: null, banner: null,
  });

  it("brings saved entries to the rule: the entry's own format and what its neighbours say of it", () => {
    const first = entry('anilist:1', 'ONA', 25, [{ type: 'SEQUEL', id: 'anilist:2', format: 'TV', startDate: null }]);
    const second = entry('anilist:2', 'TV', 12, [
      { type: 'PREQUEL', id: 'anilist:1', format: 'ONA', startDate: null },
      { type: 'SIDE_STORY', id: 'anilist:9', format: 'ONA', startDate: null },
    ]);
    const short = entry('anilist:3', 'ONA', 1);
    const out = withSeriesFormats(new Map([[first.id, first], [second.id, second], [short.id, short]]), (e) => e, (_, e) => e);
    expect(out.get('anilist:1')!.format).toBe('TV');
    expect(out.get('anilist:2')!.relations.map((r) => r.format)).toEqual(['TV', 'ONA']);
    // nothing to change: the same object
    expect(out.get('anilist:3')).toBe(short);
    // an entry kept elsewhere counts for what the relations say of it
    const alone = withSeriesFormats(new Map([[second.id, second]]), (e) => e, (_, e) => e, [first]);
    expect(alone.get('anilist:2')!.relations.map((r) => r.format)).toEqual(['TV', 'ONA']);
  });
});
