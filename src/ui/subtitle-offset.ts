// SPDX-License-Identifier: LGPL-3.0-or-later

const OFFSET_TEXT = /^([+\-−]?)\s*(\d+(?:[.,]\d{1,3})?|[.,]\d{1,3})\s*(ms|s)?$/i;

/**
 * Reads a typed subtitle delay: an optional sign (`+`, `-` or `−`) and seconds with up to three decimals (`1.25`,
 * `-0,4 s`), or milliseconds with `ms` (`350ms`). Returns milliseconds, or null when the text reads as neither.
 */
export function parseSubtitleOffset(text: string): number | null {
  const m = OFFSET_TEXT.exec(text.trim());
  if (!m) return null;
  const amount = Number(m[2]!.replace(',', '.'));
  const ms = m[3]?.toLowerCase() === 'ms' ? Math.round(amount) : Math.round(amount * 1000);
  return (m[1] === '-' || m[1] === '−' ? -ms : ms) || 0;
}
