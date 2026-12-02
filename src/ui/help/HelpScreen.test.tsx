// @vitest-environment jsdom
// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { formatBuild } from '@seikou/nas/build-info';
import { SITE_BUILD } from '../build';
import { NasHistory } from '../nas/nas-history';
import { ThemeController, type ThemeDeps } from '../theme';
import { HelpScreen } from './HelpScreen';

afterEach(cleanup);

function theme(): ThemeController {
  const media = Object.assign(new EventTarget(), { matches: false, media: '', onchange: null }) as unknown as MediaQueryList;
  const map = new Map<string, string>();
  const storage = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) } as unknown as Storage;
  return new ThemeController({ storage: () => storage, matchMedia: () => media, target: new EventTarget() as unknown as ThemeDeps['target'], doc: document });
}

describe('the help index', () => {
  it("shows this site's version in About, with a link to the changelog", () => {
    render(<HelpScreen history={new NasHistory(window)} theme={theme()} slug={null} hash="" />);
    const about = screen.getByTestId('help-about');
    expect(about.textContent).toContain(formatBuild(SITE_BUILD));
    expect(about.querySelector('a[href="/help/changelog"]')).not.toBeNull();
  });
});
