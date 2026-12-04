# @seikou/vcd

The Video CD and Super Video CD formats read without a player, from a disc image (a cue sheet and its binary files): `parseCue` parses the cue sheet into its tracks, each with its file, its mode and where it starts. It is pure TypeScript for Node, browsers and workers alike, and original code written from measurements of discs (`FORMAT.md` records every structure the package reads and how each fact is known) and from the published standards those structures follow; nothing comes from VCDImager, libvcdinfo or libcdio. It does not run a disc's menus (playback control).

The reference, with an example for every function, is at [/developers/vcd](https://bluray.pages.dev/developers/vcd).

## Modules

All of it lives in `src/`. The package root exports the names listed in `public-api.txt`; every module can also be imported by path (`@seikou/vcd/<module>`), and what the root leaves out is internal and can change without notice.

| Module | What it does |
| --- | --- |
| `cue.ts` (`parseCue`) | The cue sheet: tracks, their files, modes, indexes and pregaps. |
| `error.ts` (`VcdParseError`, `VcdMissingFileError`) | The errors the package throws. |
| `cd-image.ts` | Internal: an image as tracks of sectors through a `ByteSource`: each sector's data by its form, and disc addresses to tracks. |
| `iso9660.ts` | Internal: the file system of the first track: files by path, with their disc addresses and sizes. |
| `info.ts`, `entries.ts` | Internal: the info table (kind, version, volume in its set) and the entry table (the places playback can start at). |
| `stream.ts` | Internal: a track's sectors as the video and audio packets of its MPEG system stream, with their times. |
| `detect.ts`, `open-vcd.ts` | Internal: whether a source holds a Video CD (a cue sheet, or a copied `MPEGAV` or `MPEG2` folder), and the open disc: each track's span, length, picture, sound and entries. |
| `table.ts` | Internal: the track table (`VCD/TRACKS.JSON`) a server sends with a cue sheet, so a remote open reads nothing from the image; it is used only when it fits the cue's image. |
| `model.ts` | Internal: the tracks as Blu-ray-shaped playlists (`T02` on) with summaries for a track list. |

## Usage

```ts
import { readFile } from 'node:fs/promises';
import { parseCue } from '@seikou/vcd';

const cue = parseCue(new Uint8Array(await readFile('/discs/my-video-cd/disc.cue')));
for (const track of cue.tracks) {
  console.log(track.number, track.mode, track.file, track.index1);
}
```
