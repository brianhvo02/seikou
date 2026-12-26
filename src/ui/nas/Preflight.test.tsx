// @vitest-environment jsdom
// SPDX-License-Identifier: LGPL-3.0-or-later
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { VideoDecoderSpeed } from '@seikou/engine/protocol';
import { INITIAL_SNAPSHOT, type PlayerController } from '@seikou/engine/controller/player-controller';
import { fakeNas } from '../../../tests/helpers/fake-nas';
import type { PlaceSaver } from '../place-saver';
import { DEVICE_CHECK_COPY, ORIGINAL_ONLY } from './level-model';
import type { NasClient } from './nas-client';
import { NasHistory } from './nas-history';
import { PlayingRoute } from './playing-route';
import { Preflight } from './Preflight';

afterEach(cleanup);

/** A committed synthetic disc's files by path (fixtureDiscFiles resolves its folder from import.meta.url, which jsdom changes). */
function discFiles(name: string): Map<string, Uint8Array<ArrayBuffer>> {
  const root = join(process.cwd(), 'fixtures/synthetic', name);
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files.set(relative(root, path), new Uint8Array(readFileSync(path)));
  }
  return files;
}

describe('the NAS pre-flight', () => {
  it("says it is checking the device while an MPEG-2 disc's decoder speed probe runs, and not once it settles", async () => {
    const manifest = fakeNas(discFiles('disc-mpeg2')).spec.manifest;
    const nas = {
      manifest: vi.fn(async () => manifest),
      probe: vi.fn(async () => ({ mbps: 500 })),
      playbackPlaces: vi.fn(async () => null),
      continueWatching: vi.fn(async () => []),
      levels: vi.fn(async () => ORIGINAL_ONLY),
    } as unknown as NasClient;
    let answer: (speed: VideoDecoderSpeed | null) => void = () => undefined;
    const controller = {
      subscribe: () => () => undefined,
      getSnapshot: () => INITIAL_SNAPSHOT,
      probeVideoDecoder: vi.fn(() => new Promise<VideoDecoderSpeed | null>((resolve) => (answer = resolve))),
    } as unknown as PlayerController;
    const history = new NasHistory(window);
    render(
      <Preflight
        nas={nas}
        controller={controller}
        disc={{ id: 'd1', name: 'A made-up disc', kind: 'folder', sizeBytes: null }}
        history={history}
        playingRoute={new PlayingRoute(history, () => 0)}
        places={{ begin: vi.fn() } as unknown as PlaceSaver}
        onFacts={() => undefined}
        onCancel={() => undefined}
      />,
    );
    const line = await screen.findByTestId('nas-device-check');
    expect(line.textContent).toBe(DEVICE_CHECK_COPY);
    expect((screen.getByTestId('nas-play') as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(controller.probeVideoDecoder).toHaveBeenCalled());
    // no measurement: the pre-flight goes on without one
    await act(async () => answer(null));
    await waitFor(() => expect(screen.queryByTestId('nas-device-check')).toBeNull());
    await waitFor(() => expect((screen.getByTestId('nas-play') as HTMLButtonElement).disabled).toBe(false));
  });

  it('offers Start from beginning beside Resume when opened from a Continue watching card', async () => {
    const manifest = fakeNas(discFiles('disc1')).spec.manifest;
    const settings = { audioLanguage: null, pgLanguage: null, textFiles: [], psr1: 1, psr2: 0, psr3: 1, textOn: false, textScale: 1, shaderSet: null, volume: 1, muted: false };
    const place = {
      discKey: 'f.x', discId: 'd1', playlistId: '00001', timeUs: 3_000_000, durationUs: 4_000_000, finished: false,
      mode: 'none', title: null, psrs: [], gprs: null, settings, updatedAt: Date.now() - 60_000, deviceName: 'iPad',
    };
    const nas = {
      manifest: vi.fn(async () => manifest),
      probe: vi.fn(async () => ({ mbps: 500 })),
      playbackPlaces: vi.fn(async () => ({ defaults: settings, places: { '00001': place } })),
      continueWatching: vi.fn(async () => []),
      levels: vi.fn(async () => ORIGINAL_ONLY),
    } as unknown as NasClient;
    const controller = { subscribe: () => () => undefined, getSnapshot: () => INITIAL_SNAPSHOT } as unknown as PlayerController;
    const history = new NasHistory(window);
    render(
      <Preflight
        nas={nas}
        controller={controller}
        disc={{ id: 'd1', name: 'A made-up disc', kind: 'folder', sizeBytes: null }}
        playlistId="00001"
        startTimeS={3}
        resume
        history={history}
        playingRoute={new PlayingRoute(history, () => 0)}
        places={{ begin: vi.fn() } as unknown as PlaceSaver}
        onFacts={() => undefined}
        onCancel={() => undefined}
      />,
    );
    expect((await screen.findByTestId('resume-at')).textContent).toBe('Resume at 0:03');
    expect(screen.getByTestId('resume-start-over').textContent).toBe('Start from beginning');
  });

  it('asks again for another playlist of the disc, and not when it is only drawn again', async () => {
    const manifest = fakeNas(discFiles('disc1')).spec.manifest;
    const nas = {
      manifest: vi.fn(async () => manifest),
      probe: vi.fn(async () => ({ mbps: 500 })),
      playbackPlaces: vi.fn(async () => null),
      continueWatching: vi.fn(async () => []),
      levels: vi.fn(async () => ORIGINAL_ONLY),
    } as unknown as NasClient;
    const controller = { subscribe: () => () => undefined, getSnapshot: () => INITIAL_SNAPSHOT } as unknown as PlayerController;
    const history = new NasHistory(window);
    const playingRoute = new PlayingRoute(history, () => 0);
    const places = { begin: vi.fn() } as unknown as PlaceSaver;
    const onFacts = vi.fn();
    const screenFor = (playlistId: string) => (
      <Preflight
        nas={nas}
        controller={controller}
        disc={{ id: 'd1', name: 'A made-up disc', kind: 'folder', sizeBytes: null }}
        playlistId={playlistId}
        history={history}
        playingRoute={playingRoute}
        places={places}
        onFacts={(...args) => onFacts(...args)}
        onCancel={() => undefined}
      />
    );
    const { rerender } = render(screenFor('00001'));
    await waitFor(() => expect((screen.getByTestId('nas-play') as HTMLButtonElement).disabled).toBe(false));
    rerender(screenFor('00001'));
    expect(nas.manifest).toHaveBeenCalledTimes(1);
    expect(onFacts).toHaveBeenCalledTimes(1);
    rerender(screenFor('00002'));
    await waitFor(() => expect(nas.manifest).toHaveBeenCalledTimes(2));
    await waitFor(() => expect((screen.getByTestId('nas-play') as HTMLButtonElement).disabled).toBe(false));
  });

  it('asks for the storage once the engine says this device can buffer', async () => {
    const manifest = fakeNas(discFiles('disc1')).spec.manifest;
    const nas = {
      manifest: vi.fn(async () => manifest),
      probe: vi.fn(async () => ({ mbps: 0.001 })),
      playbackPlaces: vi.fn(async () => null),
      continueWatching: vi.fn(async () => []),
      levels: vi.fn(async () => ORIGINAL_ONLY),
    } as unknown as NasClient;
    let snapshot = { ...INITIAL_SNAPSHOT, readAheadCache: false };
    const listeners = new Set<() => void>();
    const controller = {
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      getSnapshot: () => snapshot,
    } as unknown as PlayerController;
    const history = new NasHistory(window);
    render(
      <Preflight
        nas={nas}
        controller={controller}
        disc={{ id: 'd1', name: 'A made-up disc', kind: 'folder', sizeBytes: null }}
        history={history}
        playingRoute={new PlayingRoute(history, () => 0)}
        places={{ begin: vi.fn() } as unknown as PlaceSaver}
        onFacts={() => undefined}
        onCancel={() => undefined}
      />,
    );
    await screen.findByTestId('nas-buffer-unavailable');
    act(() => {
      snapshot = { ...snapshot, readAheadCache: true };
      for (const fn of listeners) fn();
    });
    // jsdom has no storage, so the estimate that comes back holds nothing
    await screen.findByTestId('nas-buffer-too-big');
    expect((screen.getByTestId('nas-play') as HTMLButtonElement).disabled).toBe(false);
  });
});
