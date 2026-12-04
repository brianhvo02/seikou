// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { announcesFormat, withFormats } from './disc-formats';

describe('the disc formats a client says it can open', () => {
  it('adds the client’s formats to a path, with or without a query', () => {
    expect(withFormats('/api/library')).toBe('/api/library?formats=hddvd');
    expect(withFormats('/api/library?path=media')).toBe('/api/library?path=media&formats=hddvd');
  });

  it('reads them back from a request, and an older client announces none', () => {
    expect(announcesFormat(new URL('http://nas/api/library?path=a&formats=hddvd'), 'hddvd')).toBe(true);
    expect(announcesFormat(new URL('http://nas/api/library?formats=other,hddvd'), 'hddvd')).toBe(true);
    expect(announcesFormat(new URL('http://nas/api/library?path=a'), 'hddvd')).toBe(false);
    expect(announcesFormat(new URL('http://nas/api/library?formats=hddvdx'), 'hddvd')).toBe(false);
  });
});
