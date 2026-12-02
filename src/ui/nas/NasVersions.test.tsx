// @vitest-environment jsdom
// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { formatBuild, type BuildInfo } from '@seikou/nas/build-info';
import type { NasClient } from './nas-client';
import { NasVersions } from './NasVersions';

afterEach(cleanup);

const site: BuildInfo = { version: '1.0.0', channel: 'beta', commit: 'abc1234', commitsSince: 2 };

describe('NasVersions', () => {
  it("shows the site's and the NAS's versions, with the note when they differ in channel", async () => {
    const server: BuildInfo = { version: '1.0.0', channel: 'stable', commit: 'def5678', commitsSince: 0 };
    const nas = { me: vi.fn(async () => ({ owner: true, titleLibrary: true, personId: 'p', personName: 'Owner', server })) } as unknown as NasClient;
    render(<NasVersions nas={nas} site={site} />);
    const line = await screen.findByText(/This NAS: 1\.0\.0/);
    expect(line.textContent).toBe(`This site: ${formatBuild(site)} · This NAS: 1.0.0`);
    expect(screen.getByTestId('nas-version-note').textContent).toBe('This NAS runs the stable channel and this site the beta one.');
  });

  it('says unknown for a NAS that does not report its version, and shows nothing extra when me fails', async () => {
    const nas = { me: vi.fn(async () => ({ owner: true, titleLibrary: true, personId: 'p', personName: 'Owner' })) } as unknown as NasClient;
    render(<NasVersions nas={nas} site={site} />);
    expect((await screen.findByText(/This NAS: unknown/)).textContent).toContain('unknown (an older version)');
    expect(screen.queryByTestId('nas-version-note')).toBeNull();
    cleanup();
    const failing = { me: vi.fn(async () => Promise.reject(new Error('offline'))) } as unknown as NasClient;
    render(<NasVersions nas={failing} site={site} />);
    expect((await screen.findByTestId('nas-versions')).textContent).toBe(`This site: ${formatBuild(site)}`);
  });
});
