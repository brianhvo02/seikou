// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { discVolume, releaseVolume } from './volume';

describe('discVolume', () => {
  it('reads a volume and disc from one name, or from a volume folder over a disc folder', () => {
    expect(discVolume('media0/Anime/Quill Harbor/Quill Harbor Vol.2 Disc 1')).toEqual({ volume: 2, disc: 1 });
    expect(discVolume('media0/Anime/Quill Harbor/Volume 2/Disc 1')).toEqual({ volume: 2, disc: 1 });
    expect(discVolume('media0/Anime/星降りの旅人/[BDMV] 星降りの旅人 第3巻 DISC2')).toEqual({ volume: 3, disc: 2 });
  });

  it('gives a volume alone for a one-disc volume, and drops an .iso suffix', () => {
    expect(discVolume('media0/Anime/Quill Harbor/Quill Harbor Vol.3')).toEqual({ volume: 3, disc: null });
    expect(discVolume('media0/Anime/Quill Harbor/Quill Harbor Vol.4.iso')).toEqual({ volume: 4, disc: null });
  });

  it('gives nothing for a plain disc number, a box, or no number', () => {
    expect(discVolume('media0/Anime/Quill Harbor/Disc 2')).toBeNull();
    expect(discVolume('media0/Anime/Quill Harbor/BOX 1/Disc 2')).toBeNull();
    expect(discVolume('media0/Movies/Quiet Meadow')).toBeNull();
  });
});

describe('releaseVolume', () => {
  it('gives a volume folder\'s number to a disc folder with none of its own', () => {
    expect(releaseVolume('media0/Anime/[Quill Harbor][Vol.3]/BDROM')).toEqual({ volume: 3, disc: null });
    expect(releaseVolume('media0/Anime/[Quill Harbor][Vol.3]/QUILL_LABEL')).toEqual({ volume: 3, disc: null });
    expect(releaseVolume('media0/Anime/[Quill Harbor][Vol.3]/QUILL_3.iso')).toEqual({ volume: 3, disc: null });
  });

  it('gives nothing to a numbered or bonus disc, or under a folder that names a range, a disc or a box', () => {
    expect(releaseVolume('media0/Anime/[Quill Harbor][Vol.3]/BD_2')).toBeNull();
    expect(releaseVolume('media0/Anime/[Quill Harbor][Vol.3]/QUILL_5')).toBeNull();
    expect(releaseVolume('media0/Anime/[Quill Harbor][Vol.3]/BONUS')).toBeNull();
    expect(releaseVolume('media0/Anime/[Quill Harbor][Vol.1-6 Fin]/BDROM')).toBeNull();
    expect(releaseVolume('media0/Anime/Quill Harbor BOX 2 Vol.3/BDROM')).toBeNull();
    expect(releaseVolume('media0/Anime/Quill Harbor/BDROM')).toBeNull();
  });
});
