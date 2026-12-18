// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Whether an element has scrolled up out of view under a pinned header: the library's filter row, which scrolls with
 * the list below the pinned header, is watched so the header can say a filter is on once the row is gone. Behind an
 * injectable function, so tests pass a fake. Original code.
 */

/**
 * Watches `el` and calls `onChange` with true once it has scrolled up wholly behind the top `topInset` pixels of the
 * viewport (the pinned header), false once any of it is below them again; returns a function that stops watching.
 */
export type WatchScrolledPast = (el: Element, topInset: number, onChange: (past: boolean) => void) => () => void;

/**
 * The browser's watcher, an `IntersectionObserver` whose top edge is moved down by `topInset`. An element out of view
 * below the viewport counts as not past. Without `IntersectionObserver` nothing is ever reported, so nothing that
 * waits on it shows.
 */
export const watchScrolledPast: WatchScrolledPast = (el, topInset, onChange) => {
  if (typeof IntersectionObserver === 'undefined') return () => {};
  const observer = new IntersectionObserver(
    (entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      const top = entry.rootBounds?.top ?? topInset;
      onChange(!entry.isIntersecting && entry.boundingClientRect.bottom <= top);
    },
    { rootMargin: `-${Math.max(0, Math.round(topInset))}px 0px 0px 0px`, threshold: 0 },
  );
  observer.observe(el);
  return () => observer.disconnect();
};
