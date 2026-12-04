# @seikou/hddvd

The HD DVD format (advanced content) read without a player: `parsePlaylist` parses a disc's `ADV_OBJ/VPLST<nnn>.XPL` into its titles, each title's clips on its timeline with their video, audio and subtitle streams, its chapters with their names, and its audio and subtitle tracks with their languages. It is pure TypeScript with no DOM (the XML parser is its own), for Node, browsers and workers alike, and original code written from measurements of discs (`FORMAT.md` records every structure the package reads and how each fact is known), except the subtitle decoder, which is derived from FFmpeg (LGPL-2.1-or-later, see `NOTICE`). It reads decrypted discs only (no AACS), and does not run a disc's menus (the applications in `ADV_OBJ/*.aca`).

The reference, with an example for every function, is at [/developers/hddvd](https://bluray.pages.dev/developers/hddvd).

## Modules

All of it lives in `src/`. The package root exports the names listed in `public-api.txt`; every module can also be imported by path (`@seikou/hddvd/<module>`), and what the root leaves out is internal and can change without notice.

| Module | What it does |
| --- | --- |
| `playlist.ts` (`parsePlaylist`) | The playlist: titles, clips, streams, chapters, track navigation; times in microseconds. |
| `error.ts` (`HdDvdParseError`) | The error every parser throws. |
| `tmap.ts` | Internal: the time map (`<NAME>.MAP`): each unit's place in the EVO and its time in the clip. |
| `open-hddvd.ts` | Internal: opens a disc through a `ByteSource`: the playlist in use, each clip's time map and first start time. |
| `model.ts` | Internal: the titles as Blu-ray-shaped playlists (`T01` on, `FP`) with summaries for a title picker, and the names the disc gives chapters and tracks. |
| `evo.ts` | Internal: the EVO pack reader: video, audio and subtitle packets and the navigation packs. |
| `subpicture.ts` | Internal: the `8bitRLC` subtitle decoder and the joiner of its packets, derived from FFmpeg's `dvdsubdec.c`. |
| `detect.ts` | Internal: whether a disc is an HD DVD, and the playlist in use. |
| `xml.ts` | Internal: a parser for the well-formed XML a playlist is. |

## Usage

```ts
import { readFile } from 'node:fs/promises';
import { parsePlaylist } from '@seikou/hddvd';

const playlist = parsePlaylist(new Uint8Array(await readFile('/discs/my-hd-dvd/ADV_OBJ/VPLST000.XPL')));
for (const title of playlist.titles) {
  console.log(title.number, title.displayName, title.durationUs / 1e6, title.clips.map((clip) => clip.map));
}
```
