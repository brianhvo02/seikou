# @seikou/sacd

The Super Audio CD image format read without a player: `isSacdImage` tells whether a file is an SACD image (an `.iso` as rippers write one, with the master table at sector 510), `openSacd` reads its tables and `sacdPlaylists` lists the album as Blu-ray-shaped playlists (one for the whole album, or one per area when stereo and multichannel do not line up). It is pure TypeScript for Node, browsers and workers alike, and original code written from measurements of real images (`FORMAT.md` records every structure the package reads and how each fact is known); nothing comes from sacd-ripper, libsacdread or any other SACD reader. It does not decode DSD or DST sound.

The reference, with an example for every function, is at [/developers/sacd](https://bluray.pages.dev/developers/sacd).

## Modules

All of it lives in `src/`. The package root exports the names listed in `public-api.txt`; every module can also be imported by path (`@seikou/sacd/<module>`), and what the root leaves out is internal and can change without notice.

| Module | What it does |
| --- | --- |
| `image.ts` (`isSacdImage`, `SacdRead`) | Whether a file is an image, and whole sectors read by number. |
| `model.ts` (`openSacd`, `sacdPlaylists`, `SacdDisc`, `SacdPlaylistSummary`) | An image opened and its album as playlists, with album time and frame conversions (internal). |
| `area.ts`, `master.ts`, `text.ts` | The master table, the area tables with their tracks, titles and access list. |
| `locate.ts` | Where a frame is in an area's sound sectors. |
| `sound.ts` | The sound sectors put back into frames. |
| `tables-pack.ts` | The tables gathered into one small file a NAS can send. |
| `error.ts` (`SacdParseError`, `SacdErrorCode`) | The error the package throws, with a code for its kind (`cut-short` or `unreadable`). |

## Usage

```ts
import { open } from 'node:fs/promises';
import { isSacdImage, type SacdRead } from '@seikou/sacd';

const file = await open('/discs/my-album.iso');
const read: SacdRead = async (offset, length) => {
  const out = new Uint8Array(length);
  const { bytesRead } = await file.read(out, 0, length, offset);
  return out.subarray(0, bytesRead);
};
console.log(await isSacdImage(read, (await file.stat()).size));
```
