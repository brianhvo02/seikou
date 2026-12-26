// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

/** A colour as `#rrggbb` and its opacity, however it was written. */
const colour = (hex: string, opacity: string | number = 1) => `#${hex.toLowerCase()} ${Number(opacity)}`;

/** The colours of the site's dark theme (the first `:root` block), under the names Swift gives them. */
function siteColours(css: string): Record<string, string> {
  const dark = /^:root \{([^}]*)\}/m.exec(css)![1]!;
  const out: Record<string, string> = {};
  for (const [, token, value] of dark.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6}|rgba\([^)]*\))\s*;/g)) {
    const name = token!.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
    if (value!.startsWith('#')) out[name] = colour(value!.slice(1));
    else {
      const [r, g, b, a] = value!.slice(5, -1).split(',').map(Number);
      out[name] = colour([r, g, b].map((n) => n!.toString(16).padStart(2, '0')).join(''), a);
    }
  }
  return out;
}

function swiftColours(swift: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [, name, hex, opacity] of swift.matchAll(/static let (\w+) = Color\(hex: 0x([0-9a-fA-F]{6})(?:, opacity: ([\d.]+))?\)/g))
    out[name!] = colour(hex!, opacity);
  return out;
}

describe('the television’s colours', () => {
  it('are the site’s dark tokens, every one, under their own names', () => {
    const site = siteColours(read('src/ui/tokens.css'));
    expect(Object.keys(site).length).toBeGreaterThan(30);
    expect(swiftColours(read('tvos/app/Sources/Design/Theme.swift'))).toEqual(site);
  });
});
