// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { announcesEveryFormat, announcesFormat, unannouncedFormat, withFormats } from './disc-formats';

describe('the disc formats a client says it can open', () => {
  it('adds the client’s formats to a path, with or without a query', () => {
    expect(withFormats('/api/library')).toBe('/api/library?formats=hddvd,vcd,svcd,sacd,parts');
    expect(withFormats('/api/library?path=media')).toBe('/api/library?path=media&formats=hddvd,vcd,svcd,sacd,parts');
  });

  it('reads them back from a request, and an older client announces none', () => {
    expect(announcesFormat(new URL('http://nas/api/library?path=a&formats=hddvd'), 'hddvd')).toBe(true);
    expect(announcesFormat(new URL('http://nas/api/library?formats=other,hddvd'), 'hddvd')).toBe(true);
    expect(announcesFormat(new URL('http://nas/api/library?path=a'), 'hddvd')).toBe(false);
    expect(announcesFormat(new URL('http://nas/api/library?formats=hddvdx'), 'hddvd')).toBe(false);
  });

  it('keeps a disc of a newer format from a client that has not named it, and a Blu-ray or a DVD from nobody', () => {
    const old = new URL('http://nas/api/library?formats=hddvd');
    expect(unannouncedFormat('hddvd', old)).toBe(false);
    expect(unannouncedFormat('vcd', old)).toBe(true);
    expect(unannouncedFormat('svcd', new URL('http://nas/api/library?formats=hddvd,vcd'))).toBe(true);
    expect(unannouncedFormat('svcd', new URL('http://nas/api/library?formats=hddvd,vcd,svcd,parts'))).toBe(false);
    expect(announcesEveryFormat(old)).toBe(false);
    expect(announcesEveryFormat(new URL(`http://nas${withFormats('/api/library')}`))).toBe(true);
    // a Super Audio CD image is kept from a client that names every other format but it
    expect(unannouncedFormat('sacd', new URL('http://nas/api/library?formats=hddvd,vcd,svcd'))).toBe(true);
    expect(announcesEveryFormat(new URL('http://nas/api/library?formats=hddvd,vcd,svcd'))).toBe(false);
    expect(unannouncedFormat('sacd', new URL('http://nas/api/library?formats=hddvd,vcd,svcd,sacd'))).toBe(false);
    for (const format of ['bdmv', 'dvd', undefined]) expect(unannouncedFormat(format, new URL('http://nas/api/library'))).toBe(false);
  });
});
