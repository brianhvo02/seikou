// SPDX-License-Identifier: LGPL-3.0-or-later
import { useCallback, useEffect, useRef, type ReactElement } from 'react';
import type { Chapter } from '@seikou/engine/nav/timeline';
import { nameLang } from './name-lang';

interface AlbumCaptionProps {
  /** Whether the playlist open is audio-only (an album); nothing is drawn otherwise. */
  readonly audioOnly: boolean;
  /** The disc's album title, or null when it has none. */
  readonly albumTitle: string | null;
  /** The album's tracks, named by the disc. */
  readonly chapters: readonly Chapter[];
  /** The playing time, in microseconds on the playlist's time. */
  readonly timeUs: number;
}

/** The track the time is in: the last chapter that starts at or before it (the first before any). */
function trackAt(chapters: readonly Chapter[], timeUs: number): { readonly number: number; readonly name: string } | null {
  if (chapters.length === 0) return null;
  let at = 0;
  chapters.forEach((c, i) => {
    if (c.startUs <= timeUs) at = i;
  });
  const name = chapters[at]!.name?.trim();
  return { number: at + 1, name: name ? name : `Track ${at + 1}` };
}

/**
 * Keeps `--bar-height` on the caption at the height of the control bar beside it: the bar there now, or the one that
 * comes later (the caption's parent is watched for it), followed through its resizes. Returns what stops it.
 */
function followBar(el: HTMLElement): () => void {
  const parent = el.parentElement;
  if (!parent) return () => {};
  let bar: HTMLElement | null = null;
  let sizes: ResizeObserver | null = null;
  const update = (): void => {
    if (bar) el.style.setProperty('--bar-height', `${bar.offsetHeight}px`);
  };
  const find = (): void => {
    const now = parent.querySelector<HTMLElement>('.control-bar');
    if (now === bar) return;
    sizes?.disconnect();
    sizes = null;
    bar = now;
    if (!bar) return;
    update();
    if (typeof ResizeObserver !== 'undefined') {
      sizes = new ResizeObserver(update);
      sizes.observe(bar);
    }
  };
  find();
  const children = typeof MutationObserver !== 'undefined' ? new MutationObserver(find) : null;
  children?.observe(parent, { childList: true });
  return () => {
    children?.disconnect();
    sizes?.disconnect();
  };
}

/**
 * The caption over an album's visualizer: the album's title and, under it, the name of the track playing ("Track n"
 * when the disc names none), bottom left. It stays while the album plays (the controls fade, it does not), sits above
 * the control bar when that is shown, is selectable text, and takes no pointer events outside the text. Nothing is
 * drawn when the playlist is not audio-only or there is neither a title nor a track. It follows the control bar's height
 * (a custom property it keeps from the bar's size, whichever of the two mounts first), so it stands directly above
 * the bar however the bar wraps.
 */
export function AlbumCaption({ audioOnly, albumTitle, chapters, timeUs }: AlbumCaptionProps): ReactElement | null {
  const stop = useRef<(() => void) | null>(null);
  // a callback ref: the caption may mount after the album opens (its text arrives later), and the bar after the caption
  const ref = useCallback((el: HTMLDivElement | null) => {
    stop.current?.();
    stop.current = el ? followBar(el) : null;
  }, []);
  useEffect(() => () => stop.current?.(), []);
  if (!audioOnly) return null;
  const track = trackAt(chapters, timeUs);
  if (!albumTitle && !track) return null;
  return (
    <div ref={ref} className="album-caption" data-testid="album-caption">
      {albumTitle && (
        <p className="album-title" data-testid="album-title" lang={nameLang(albumTitle)}>
          {albumTitle}
        </p>
      )}
      {track && (
        <p className="album-track" data-testid="album-track" lang={nameLang(track.name)}>
          {track.name}
        </p>
      )}
    </div>
  );
}
