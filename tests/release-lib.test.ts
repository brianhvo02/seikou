// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { backMergeChangelog, checkFinishable, compareVersions, cutChangelog, newestVersion, refreshPackages, ReleaseError, sectionOf, setVersion, unreleasedNotes } from '../scripts/release-lib';

const HEAD = '# Changelog\n\nIntro.\n\n';
const OLD = '## 1.0.0 — 2026-12-02\n\n### Added\n\n- Everything.\n';
const withUnreleased = (body: string): string => `${HEAD}## Unreleased\n\n${body}${body ? '\n' : ''}${OLD}`;
const NOTES = '### Added\n\n- Feature B.\n\n### Fixed\n\n- Fix A.\n';

describe('compareVersions', () => {
  it('compares x.y.z numerically and refuses anything else', () => {
    expect(compareVersions('1.10.0', '1.9.9')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareVersions('1.0.0', '1.0.1')).toBeLessThan(0);
    expect(() => compareVersions('v1', '1.0.0')).toThrow(ReleaseError);
  });
});

describe('unreleasedNotes', () => {
  it('reads the body under Unreleased, empty or not, and refuses a changelog without it', () => {
    expect(unreleasedNotes(withUnreleased(NOTES))).toBe(NOTES.trim());
    expect(unreleasedNotes(withUnreleased(''))).toBe('');
    expect(() => unreleasedNotes(HEAD + OLD)).toThrow('no Unreleased section');
  });
});

describe('cutChangelog', () => {
  it('moves Unreleased under the version, below a fresh empty Unreleased, above older versions', () => {
    expect(cutChangelog(withUnreleased(NOTES), '1.1.0', '2026-12-10')).toBe(`${HEAD}## Unreleased\n\n## 1.1.0 — 2026-12-10\n\n${NOTES}\n${OLD}`);
  });
  it('refuses an empty Unreleased, a version already in the changelog, and a changelog without Unreleased', () => {
    expect(() => cutChangelog(withUnreleased(''), '1.1.0', 'd')).toThrow('Unreleased is empty');
    expect(() => cutChangelog(withUnreleased(NOTES), '1.0.0', 'd')).toThrow('1.0.0 is already in the changelog');
    expect(() => cutChangelog(HEAD + OLD, '1.1.0', 'd')).toThrow('no Unreleased section');
  });
});

describe('sectionOf', () => {
  it("gives a version's notes, without its heading", () => {
    const cut = cutChangelog(withUnreleased(NOTES), '1.1.0', '2026-12-10');
    expect(sectionOf(cut, '1.1.0')).toBe(NOTES.trim());
    expect(sectionOf(cut, '1.0.0')).toBe('### Added\n\n- Everything.');
    expect(() => sectionOf(cut, '9.9.9')).toThrow('9.9.9 is not in the changelog');
  });
});

describe('backMergeChangelog', () => {
  it("puts a patch's section below main's Unreleased and drops the lines it holds from Unreleased", () => {
    const main = withUnreleased(NOTES);
    const patch = '## 1.0.1 — 2026-12-05\n\n### Fixed\n\n- Fix A.\n';
    expect(backMergeChangelog(main, patch)).toBe(`${HEAD}## Unreleased\n\n### Added\n\n- Feature B.\n\n${patch}\n${OLD}`);
  });
  it('leaves Unreleased empty when the patch held all of it', () => {
    const main = withUnreleased('### Fixed\n\n- Fix A.\n');
    const patch = '## 1.0.1 — 2026-12-05\n\n### Fixed\n\n- Fix A.\n';
    expect(backMergeChangelog(main, patch)).toBe(`${HEAD}## Unreleased\n\n${patch}\n${OLD}`);
  });
});

describe('setVersion', () => {
  it('changes only the version field', () => {
    expect(setVersion('{\n  "name": "x",\n  "version": "0.1.0",\n  "private": true\n}\n', '1.0.0')).toBe('{\n  "name": "x",\n  "version": "1.0.0",\n  "private": true\n}\n');
    expect(() => setVersion('{\n  "name": "x"\n}\n', '1.0.0')).toThrow(ReleaseError);
  });
});

describe('newestVersion', () => {
  it('picks the highest v<x.y.z> tag, numerically, ignoring others', () => {
    expect(newestVersion(['v1.0.0', 'v1.10.0', 'v1.9.0', 'foo', 'v2'])).toBe('1.10.0');
    expect(newestVersion([])).toBeNull();
  });
});

describe('checkFinishable', () => {
  const released = '# Changelog\n\n## Unreleased\n\n## 1.0.0 — 2026-12-02\n\n### Added\n\n- Thing.\n';

  it('accepts a tree whose changelog has the section and whose package.json has the version, even after later commits', () => {
    expect(() => checkFinishable(released, '1.0.0', '1.0.0')).not.toThrow();
  });

  it('refuses when the changelog has no section for the version (the release was never cut)', () => {
    expect(() => checkFinishable(released, '1.0.0', '1.1.0')).toThrow(ReleaseError);
    expect(() => checkFinishable(released, '1.0.0', '1.1.0')).toThrow('1.1.0 is not in the changelog');
  });

  it('refuses when package.json carries another version', () => {
    expect(() => checkFinishable(released, '0.1.0', '1.0.0')).toThrow("package.json's version is 0.1.0, not 1.0.0");
  });
});

describe('refreshPackages', () => {
  const file = '# why\nARG PACKAGES_REFRESHED=2026-12-16\nFROM debian\nRUN echo "$PACKAGES_REFRESHED"\n';
  it("sets the server image's refresh date to the release's day and leaves the rest alone", () => {
    expect(refreshPackages(file, '2027-01-05')).toBe('# why\nARG PACKAGES_REFRESHED=2027-01-05\nFROM debian\nRUN echo "$PACKAGES_REFRESHED"\n');
  });
  it('refuses a Dockerfile with no refresh date, or with two', () => {
    expect(() => refreshPackages('FROM debian\n', '2027-01-05')).toThrow(ReleaseError);
    expect(() => refreshPackages(file + file, '2027-01-05')).toThrow(ReleaseError);
  });
});
