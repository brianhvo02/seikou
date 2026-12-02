// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { formatBuild, isBuildInfo, parseDescribe } from './build-info';

describe('build info', () => {
  it('formats each channel', () => {
    expect(formatBuild({ version: '1.0.0', channel: 'stable', commit: '62b33ff', commitsSince: 0 })).toBe('1.0.0');
    expect(formatBuild({ version: '1.0.0', channel: 'beta', commit: '62b33ff', commitsSince: 12 })).toBe('1.0.0 beta · 12 since · 62b33ff');
    expect(formatBuild({ version: '1.0.0', channel: 'dev', commit: '62b33ff-dirty', commitsSince: 3 })).toBe('1.0.0 dev · 62b33ff-dirty');
  });

  it('parses git describe, dirty or not, and no tag', () => {
    expect(parseDescribe('v1.0.0-12-g62b33ff', '62b33ff')).toEqual({ version: '1.0.0', commit: '62b33ff', commitsSince: 12 });
    expect(parseDescribe('v1.2.3-0-gabcdef1-dirty', 'abcdef1')).toEqual({ version: '1.2.3', commit: 'abcdef1-dirty', commitsSince: 0 });
    expect(parseDescribe(null, 'abcdef1')).toEqual({ version: '0.0.0', commit: 'abcdef1', commitsSince: 0 });
  });

  it('checks wire input', () => {
    expect(isBuildInfo({ version: '1.0.0', channel: 'beta', commit: 'a', commitsSince: 1 })).toBe(true);
    expect(isBuildInfo({ version: '1.0.0', channel: 'nightly', commit: 'a', commitsSince: 1 })).toBe(false);
    expect(isBuildInfo({ version: 1, channel: 'beta', commit: 'a', commitsSince: 1 })).toBe(false);
    expect(isBuildInfo(null)).toBe(false);
  });
});
