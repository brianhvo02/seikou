// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { BuildChannel, BuildInfo } from '@seikou/nas/build-info';
import { versionLines } from './version-model';

const b = (version: string, channel: BuildChannel): BuildInfo => ({ version, channel, commit: 'abc1234', commitsSince: 0 });

describe('versionLines', () => {
  it('has no note when the channels match and the NAS is on the same major', () => {
    expect(versionLines(b('1.2.0', 'stable'), b('1.0.0', 'stable'))).toEqual({ site: '1.2.0', server: '1.0.0', note: null });
  });
  it('notes a different channel', () => {
    expect(versionLines(b('1.0.0', 'beta'), b('1.0.0', 'stable')).note).toBe('This NAS runs the stable channel and this site the beta one.');
  });
  it('notes an older major on the NAS', () => {
    expect(versionLines(b('2.0.0', 'stable'), b('1.4.0', 'stable')).note).toBe(
      'This NAS runs an older major version (1.4.0) than this site (2.0.0); some features may not work until it is updated.',
    );
  });
  it('says nothing more for an older NAS that does not report its version', () => {
    expect(versionLines(b('1.0.0', 'stable'), null)).toEqual({ site: '1.0.0', server: 'unknown (an older version)', note: null });
  });
  it('never notes the channel of a dev build on either side', () => {
    expect(versionLines(b('1.0.0', 'dev'), b('1.0.0', 'stable')).note).toBeNull();
    expect(versionLines(b('1.0.0', 'stable'), b('1.0.0', 'dev')).note).toBeNull();
  });
});
