// @vitest-environment jsdom
// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { AlbumCaption } from './AlbumCaption';

afterEach(cleanup);

const chapters = [
  { index: 0, startUs: 0, name: 'Harbour Lights' },
  { index: 1, startUs: 200e6, name: '' },
  { index: 2, startUs: 400e6, name: '星降りの旅人' },
];
const base = { audioOnly: true, albumTitle: 'Lantern Road I', chapters, timeUs: 10e6 };

/** A control bar 48 px tall (jsdom lays nothing out, so its height is set by hand). */
function Bar(): ReactElement {
  return <div className="control-bar" data-testid="control-bar" ref={(el) => void (el && Object.defineProperty(el, 'offsetHeight', { value: 48, configurable: true }))} />;
}

/** The caption beside the bar, as the player screen has them. */
function Screen(props: Parameters<typeof AlbumCaption>[0] & { readonly bar: boolean }): ReactElement {
  const { bar, ...caption } = props;
  return (
    <div>
      <AlbumCaption {...caption} />
      {bar && <Bar />}
    </div>
  );
}

const barHeight = (): string => screen.getByTestId('album-caption').style.getPropertyValue('--bar-height');

describe('AlbumCaption', () => {
  it('shows the album and the track the time is in', () => {
    render(<AlbumCaption {...base} />);
    expect(screen.getByTestId('album-title').textContent).toBe('Lantern Road I');
    expect(screen.getByTestId('album-track').textContent).toBe('Harbour Lights');
  });

  it('follows the time into the next track, and names an unnamed one "Track n"', () => {
    const { rerender } = render(<AlbumCaption {...base} timeUs={250e6} />);
    expect(screen.getByTestId('album-track').textContent).toBe('Track 2');
    rerender(<AlbumCaption {...base} timeUs={500e6} />);
    expect(screen.getByTestId('album-track').textContent).toBe('星降りの旅人');
  });

  it('tags a Japanese name with its language and leaves a Latin one alone', () => {
    render(<AlbumCaption {...base} albumTitle="月影" timeUs={500e6} />);
    expect(screen.getByTestId('album-title').getAttribute('lang')).toBe('ja');
    expect(screen.getByTestId('album-track').getAttribute('lang')).toBe('ja');
    cleanup();
    render(<AlbumCaption {...base} />);
    expect(screen.getByTestId('album-title').hasAttribute('lang')).toBe(false);
  });

  it('shows only the track when the album has no title', () => {
    render(<AlbumCaption {...base} albumTitle={null} />);
    expect(screen.queryByTestId('album-title')).toBeNull();
    expect(screen.getByTestId('album-track').textContent).toBe('Harbour Lights');
  });

  it('renders nothing when the playlist is not audio-only, or has no chapters and no title', () => {
    const { container, rerender } = render(<AlbumCaption {...base} audioOnly={false} />);
    expect(container.firstChild).toBeNull();
    rerender(<AlbumCaption {...base} albumTitle={null} chapters={[]} />);
    expect(container.firstChild).toBeNull();
  });

  it('stands above the bar when its text arrives after the album opens', () => {
    const { rerender } = render(<Screen {...base} albumTitle={null} chapters={[]} bar />);
    expect(screen.queryByTestId('album-caption')).toBeNull();
    rerender(<Screen {...base} bar />);
    expect(barHeight()).toBe('48px');
  });

  it('stands above the bar when the bar comes after it', async () => {
    const { rerender } = render(<Screen {...base} bar={false} />);
    expect(barHeight()).toBe('');
    rerender(<Screen {...base} bar />);
    // the bar's arrival is seen by an observer of the caption's parent, which reports after the change
    await new Promise((r) => setTimeout(r, 0));
    expect(barHeight()).toBe('48px');
  });
});
