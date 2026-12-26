// @vitest-environment jsdom
// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { INITIAL_SNAPSHOT, type PlayerController, type PlayerSnapshot } from '@seikou/engine/controller/player-controller';
import { ControlBar } from './ControlBar';
import type { ShaderModel, ShaderModelState } from './shader-model';

vi.mock('./ShaderMenu', () => ({ ShaderMenu: () => <div data-testid="shader-menu" /> }));
vi.mock('./SubtitleMenu', () => ({ SubtitleMenu: () => <div data-testid="subtitle-menu" /> }));
vi.mock('./AudioMenu', () => ({ AudioMenu: () => null }));

afterEach(cleanup);

function bar(over: Partial<PlayerSnapshot>) {
  const controller = {
    audioOutputChannels: 2,
    seek: vi.fn(),
    setVisualizer: vi.fn(),
    setVideoPath: vi.fn(),
    setDeinterlace: vi.fn(),
    setNightMode: vi.fn(),
  } as unknown as PlayerController;
  const snapshot: PlayerSnapshot = { ...INITIAL_SNAPSHOT, engineState: 'paused', currentPlaylistId: 'album', durationUs: 600e6, ...over };
  const element = (shown: PlayerSnapshot) => (
    <ControlBar
      controller={controller}
      snapshot={shown}
      shaderModel={{} as ShaderModel}
      shaderState={{} as ShaderModelState}
      visible
      onOpenPlaylists={() => undefined}
      onMenuKey={() => undefined}
      remoteOpen={false}
      onToggleRemote={() => undefined}
      onMenuOpenChange={() => undefined}
    />
  );
  const { rerender } = render(element(snapshot));
  /** The player reports a new time. */
  const tell = (timeUs: number): void => rerender(element({ ...snapshot, timeUs }));
  return Object.assign(controller, { tell });
}

describe('ControlBar for an album', () => {
  it('has fast forward, fast reverse, slow motion and frame step for a film', () => {
    bar({ audioOnly: false });
    expect(screen.queryByTestId('fast-forward')).not.toBeNull();
    expect(screen.queryByTestId('rewind')).not.toBeNull();
    expect(screen.queryByTestId('slow-motion')).not.toBeNull();
    expect(screen.queryByTestId('frame-step')).not.toBeNull();
    expect(screen.queryByTestId('frame-back')).not.toBeNull();
    expect(screen.queryByTestId('subtitle-menu')).not.toBeNull();
    expect(screen.queryByTestId('shader-menu')).not.toBeNull();
  });

  it('has no Subtitles or Shaders for an audio-only playlist', () => {
    bar({ audioOnly: true });
    expect(screen.queryByTestId('subtitle-menu')).toBeNull();
    expect(screen.queryByTestId('shader-menu')).toBeNull();
  });

  it('has none of them for an audio-only playlist, but keeps play, the chapter buttons and the seek bar', () => {
    bar({ audioOnly: true });
    for (const id of ['fast-forward', 'rewind', 'slow-motion', 'frame-step', 'frame-back']) expect(screen.queryByTestId(id)).toBeNull();
    expect(screen.queryByTestId('play-toggle')).not.toBeNull();
    expect(screen.queryByTestId('next-chapter')).not.toBeNull();
    expect(screen.queryByTestId('seek')).not.toBeNull();
    expect(screen.queryByTestId('transport-extra')).toBeNull();
  });

  it('offers the Visualizer in the menu only for an audio-only playlist, and sends the pick to the engine', () => {
    bar({ audioOnly: false });
    fireEvent.click(screen.getByTestId('video-output-menu'));
    expect(screen.queryByTestId('visualizer-beam')).toBeNull();
    expect(screen.queryByTestId('deinterlace-auto')).not.toBeNull();
    cleanup();
    const controller = bar({ audioOnly: true });
    fireEvent.click(screen.getByTestId('video-output-menu'));
    expect(screen.queryByTestId('deinterlace-auto')).toBeNull();
    fireEvent.click(screen.getByTestId('visualizer-score'));
    expect(controller.setVisualizer).toHaveBeenCalledWith('score');
  });
});

describe('the seek bar', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('lets the thumb follow the time again once the player is within a second of a seek\u2019s target', () => {
    const controller = bar({ timeUs: 10e6 });
    const seek = screen.getByTestId<HTMLInputElement>('seek');
    fireEvent.change(seek, { target: { value: '60000000' } });
    controller.tell(20e6);
    expect(seek.value).toBe('60000000');
    controller.tell(59.5e6);
    expect(seek.value).toBe('59500000');
    controller.tell(70e6);
    expect(seek.value).toBe('70000000');
  });

  it('gives up holding the thumb at a seek\u2019s target after 3 s', () => {
    vi.useFakeTimers();
    const controller = bar({ timeUs: 10e6 });
    const seek = screen.getByTestId<HTMLInputElement>('seek');
    fireEvent.change(seek, { target: { value: '60000000' } });
    expect(controller.seek).toHaveBeenCalledWith(60e6);
    act(() => {
      vi.advanceTimersByTime(2999);
    });
    expect(seek.value).toBe('60000000');
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(seek.value).toBe('10000000');
  });
});
