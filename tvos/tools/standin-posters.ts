// SPDX-License-Identifier: LGPL-3.0-or-later
// Gives the stand-in's titles posters, which the browser tests' fixtures leave out: loaded by Node before the NAS
// server's own code (standin.ts sets it in NODE_OPTIONS). The server then reads a copy of the metadata fixture that
// names a picture for every title, kept in the folder STANDIN_POSTERS names and standin.ts removes, and is handed a drawn one when it fetches it. Every other request goes out as ever.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodePng } from '../../tests/ass-trace/png.ts';

/** On the host the server takes AniList's pictures from; the path is made up. */
const POSTERS = 'https://s4.anilist.co/seikou-standin/';

/** A gradient with a sun in it, in colours of its own for each `n`. */
function poster(n: number, width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  const top = [40 + ((n * 67) % 150), 60 + ((n * 41) % 110), 110 + ((n * 29) % 90)];
  for (let y = 0, at = 0; y < height; y++) {
    for (let x = 0; x < width; x++, at += 4) {
      const sun = Math.hypot(x - width * 0.68, y - height * 0.24) < width * 0.13;
      const fade = 1 - (y / height) * 0.85;
      rgba.set(sun ? [255, 213, 138, 255] : [top[0]! * fade, top[1]! * fade, top[2]! * fade + 20, 255], at);
    }
  }
  return encodePng(width, height, rgba);
}

// NODE_OPTIONS reaches every process the stand-in starts; only the server itself has art
if (process.argv[1]?.endsWith('server.mjs') && process.argv[2] === undefined && process.env.METADATA_FIXTURE && process.env.STANDIN_POSTERS) {
  const metadata = JSON.parse(readFileSync(process.env.METADATA_FIXTURE, 'utf8')) as Record<string, { poster: unknown }[]>;
  Object.values(metadata).flat().forEach((entry, n) => {
    entry.poster = { small: `${POSTERS}${n}/230`, large: `${POSTERS}${n}/460` };
  });
  const copy = join(process.env.STANDIN_POSTERS, 'metadata.json');
  writeFileSync(copy, JSON.stringify(metadata));
  process.env.METADATA_FIXTURE = copy;

  const fetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(POSTERS)) return fetch(input, init);
    const [n, width] = url.slice(POSTERS.length).split('/').map(Number);
    return Promise.resolve(new Response(poster(n!, width!, width! * 1.5) as BodyInit, { headers: { 'content-type': 'image/png' } }));
  };
}
