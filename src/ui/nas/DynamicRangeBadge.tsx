// SPDX-License-Identifier: LGPL-3.0-or-later
import type { ReactElement } from 'react';
import type { DynamicRange } from '@seikou/nas';
import { dynamicRangeBadge, formatLabels, type FormatFacts } from './library-model';

/** A disc's or title's HDR badge (`DV`, `HDR10+`, `HDR10`); nothing for SDR or a NAS that sends no dynamic range. */
export function DynamicRangeBadge({ range }: { readonly range: DynamicRange | null | undefined }): ReactElement | null {
  const text = dynamicRangeBadge(range);
  return text ? (
    <span className="badge" data-testid="dynamic-range-badge">
      {text}
    </span>
  ) : null;
}

/**
 * A disc's or title's short labels on one line: what it is when no Blu-ray (`DVD`, `HD DVD`, `VCD`, `SVCD`), `3D`, and
 * its HDR format; nothing when it has none.
 */
export function FormatBadges(facts: FormatFacts): ReactElement | null {
  const labels = formatLabels(facts);
  return labels.length > 0 ? (
    <span className="badge-line">
      {labels.map((l) => (
        <span key={l.id} className="badge" data-testid={`${l.id}-badge`} title={l.title}>
          {l.text}
        </span>
      ))}
    </span>
  ) : null;
}
