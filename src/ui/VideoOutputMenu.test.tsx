// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { DeinterlaceMode } from '@seikou/engine/protocol';
import { VideoOutputMenu } from './VideoOutputMenu';
import { HdrBadge } from './HdrBadge';

afterEach(cleanup);

const menu = (props: { value?: 'auto' | 'element' | 'canvas'; onPick?: (p: string) => void; deinterlace?: DeinterlaceMode; onDeinterlace?: (m: DeinterlaceMode) => void }): ReturnType<typeof render> =>
  render(<VideoOutputMenu value={props.value ?? 'auto'} onPick={props.onPick ?? (() => undefined)} deinterlace={props.deinterlace ?? 'auto'} onDeinterlace={props.onDeinterlace ?? (() => undefined)} onOpenChange={() => undefined} />);

describe('VideoOutputMenu', () => {
  it('lists the three options with the current one checked, and picks one', () => {
    const onPick = vi.fn();
    menu({ onPick });
    fireEvent.click(screen.getByTestId('video-output-menu'));
    const items = screen.getAllByRole('menuitemradio').filter((i) => i.hasAttribute('data-path'));
    expect(items.map((i) => [i.getAttribute('data-path'), i.textContent, i.getAttribute('aria-checked')])).toEqual([
      ['auto', "Auto (HDR through the browser's video player)", 'true'],
      ['element', 'Always the video player', 'false'],
      ['canvas', 'Always the canvas', 'false'],
    ]);
    expect(screen.getByText(/next playlist/i)).toBeTruthy();
    fireEvent.click(items[2]);
    expect(onPick).toHaveBeenCalledWith('canvas');
  });

  it('does not repeat the current one', () => {
    const onPick = vi.fn();
    menu({ value: 'element', onPick });
    fireEvent.click(screen.getByTestId('video-output-menu'));
    fireEvent.click(screen.getAllByRole('menuitemradio')[1]);
    expect(onPick).not.toHaveBeenCalled();
  });

  it('lists Deinterlacing Auto (checked) and Off, and picks Off', () => {
    const onDeinterlace = vi.fn();
    menu({ onDeinterlace });
    fireEvent.click(screen.getByTestId('video-output-menu'));
    expect(screen.getByText('Deinterlacing')).toBeTruthy();
    expect(screen.getByTestId('deinterlace-auto').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('deinterlace-off').getAttribute('aria-checked')).toBe('false');
    fireEvent.click(screen.getByTestId('deinterlace-auto'));
    expect(onDeinterlace).not.toHaveBeenCalled();
  });

  it('calls onDeinterlace with off when Off is picked', () => {
    const onDeinterlace = vi.fn();
    menu({ onDeinterlace });
    fireEvent.click(screen.getByTestId('video-output-menu'));
    fireEvent.click(screen.getByTestId('deinterlace-off'));
    expect(onDeinterlace).toHaveBeenCalledWith('off');
  });

  it('lists Sound with the choice checked and what plays now, and picks Always stereo', () => {
    const onPick = vi.fn();
    render(<VideoOutputMenu value="auto" onPick={() => undefined} deinterlace="auto" onDeinterlace={() => undefined} sound={{ value: 'auto', playing: 6, onPick }} onOpenChange={() => undefined} />);
    fireEvent.click(screen.getByTestId('video-output-menu'));
    expect(screen.getByTestId('sound-auto').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('sound-now').textContent).toBe('Playing 5.1. A Sound change applies after a reload.');
    fireEvent.click(screen.getByTestId('sound-stereo'));
    expect(onPick).toHaveBeenCalledWith('stereo');
  });
});

function media(initial: boolean): { mm: (q: string) => MediaQueryList; set(v: boolean): void; queries: string[] } {
  const target = new EventTarget();
  const list = Object.assign(target, { matches: initial, media: '' }) as unknown as MediaQueryList & { matches: boolean };
  const queries: string[] = [];
  return {
    mm: (q) => (queries.push(q), list),
    set: (v) => {
      (list as { matches: boolean }).matches = v;
      target.dispatchEvent(new Event('change'));
    },
    queries,
  };
}

describe('HdrBadge', () => {
  it('shows for an HDR stream on an HDR display only', () => {
    const hdr = media(true);
    const { rerender } = render(<HdrBadge active matchMedia={hdr.mm} />);
    const badge = screen.getByTestId('hdr-badge');
    expect(badge.textContent).toBe('HDR');
    expect(badge.className).toBe('level-badge');
    expect(hdr.queries).toContain('(dynamic-range: high)');
    rerender(<HdrBadge active={false} matchMedia={hdr.mm} />);
    expect(screen.queryByTestId('hdr-badge')).toBeNull();
  });

  it('stays hidden on an SDR display and follows the display changing', () => {
    const sdr = media(false);
    render(<HdrBadge active matchMedia={sdr.mm} />);
    expect(screen.queryByTestId('hdr-badge')).toBeNull();
    act(() => sdr.set(true));
    expect(screen.getByTestId('hdr-badge')).toBeTruthy();
    act(() => sdr.set(false));
    expect(screen.queryByTestId('hdr-badge')).toBeNull();
  });

  it('shows a Night mode switch, checked from its prop, and reports a pick', () => {
    const onPick = vi.fn();
    render(<VideoOutputMenu value="auto" onPick={() => undefined} deinterlace="auto" onDeinterlace={() => undefined} night={{ on: false, onPick }} onOpenChange={() => undefined} />);
    fireEvent.click(screen.getByTestId('video-output-menu'));
    const item = screen.getByTestId('night-mode');
    expect(item.getAttribute('aria-checked')).toBe('false');
    expect(item.className).toBe('menu-switch');
    expect(item.textContent).toBe('Night modeOff');
    expect(screen.getByText('Louder speech, quieter effects, for low volume')).toBeTruthy();
    fireEvent.click(item);
    expect(onPick).toHaveBeenCalledWith(true);
  });
});

describe('VideoOutputMenu 3D', () => {
  const open = (stereo?: { value: 'off' | 'side-by-side' | 'top-bottom' | 'anaglyph'; onPick(m: string): void }) => {
    render(<VideoOutputMenu value="auto" onPick={() => undefined} deinterlace="auto" onDeinterlace={() => undefined} {...(stereo ? { stereo } : {})} onOpenChange={() => undefined} />);
    fireEvent.click(screen.getByTestId('video-output-menu'));
  };

  it('lists Off (checked), Side by side, Top and bottom and Anaglyph, says what each needs, and picks one', () => {
    const onPick = vi.fn();
    open({ value: 'off', onPick });
    const items = ['off', 'side-by-side', 'top-bottom', 'anaglyph'].map((m) => screen.getByTestId(`stereo-${m}`));
    expect(items.map((i) => [i.textContent, i.getAttribute('aria-checked')])).toEqual([['Off', 'true'], ['Side by side', 'false'], ['Top and bottom', 'false'], ['Anaglyph (red and cyan glasses)', 'false']]);
    expect(screen.getByTestId('stereo-hint').textContent).toMatch(/3D Blu-ray/);
    expect(screen.getByTestId('stereo-hint').textContent).toMatch(/3D television or projector/);
    fireEvent.click(items[3]!);
    expect(onPick).toHaveBeenCalledWith('anaglyph');
  });

  it('does not repeat the current one, and shows no 3D group without the prop', () => {
    const onPick = vi.fn();
    open({ value: 'anaglyph', onPick });
    fireEvent.click(screen.getByTestId('stereo-anaglyph'));
    expect(onPick).not.toHaveBeenCalled();
    cleanup();
    open();
    expect(screen.queryByTestId('stereo-off')).toBeNull();
  });
});

describe('VideoOutputMenu visualizer', () => {
  it('lists Visualizer Beam, Score and Off with the current one checked, and picks one at once', () => {
    const onPick = vi.fn();
    render(
      <VideoOutputMenu value="auto" onPick={() => undefined} deinterlace="auto" onDeinterlace={() => undefined} visualizer={{ value: 'beam', onPick }} onOpenChange={() => undefined} />,
    );
    fireEvent.click(screen.getByTestId('video-output-menu'));
    expect(screen.getByText('Visualizer')).toBeTruthy();
    const items = ['beam', 'score', 'off'].map((m) => screen.getByTestId(`visualizer-${m}`));
    expect(items.map((i) => [i.textContent, i.getAttribute('aria-checked')])).toEqual([
      ['Beam', 'true'],
      ['Score', 'false'],
      ['Off', 'false'],
    ]);
    // the groups that only concern a picture are not offered for an album
    expect(screen.queryByTestId('deinterlace-auto')).toBeNull();
    expect(screen.queryByText('Deinterlacing')).toBeNull();
    expect(document.querySelector('[data-path]')).toBeNull();
    fireEvent.click(items[0]!);
    expect(onPick).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('video-output-menu'));
    fireEvent.click(screen.getByTestId('visualizer-off'));
    expect(onPick).toHaveBeenCalledWith('off');
  });

  it('has no Visualizer group without the prop', () => {
    menu({});
    fireEvent.click(screen.getByTestId('video-output-menu'));
    expect(screen.queryByText('Visualizer')).toBeNull();
  });

  it('is the Display button for an album, and the Video output button for a film', () => {
    render(<VideoOutputMenu value="auto" onPick={() => undefined} deinterlace="auto" onDeinterlace={() => undefined} visualizer={{ value: 'beam', onPick: () => undefined }} onOpenChange={() => undefined} />);
    expect(screen.getByTestId('video-output-menu').textContent).toBe('Display');
    cleanup();
    menu({});
    expect(screen.getByTestId('video-output-menu').textContent).toBe('Video output');
  });
});
