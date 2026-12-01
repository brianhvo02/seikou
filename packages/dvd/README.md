# @seikou/dvd

The DVD-Video format read without a player: `openDvd` reads a disc's `VIDEO_TS.IFO` and every `VTS_nn_0.IFO` through a read function the host gives it, falling back to each file's `.BUP` backup, and `parseVmg` and `parseVts` parse one IFO each into its titles, chapters, program chains (programs, cells, commands, palette, stream control), menu language units, stream attributes, time maps and address tables. `dvdPlaylists` turns the titles into Blu-ray-shaped playlists (`Mpls` from `@seikou/bdmv`: a play item per cell, a chapter mark per PTT, a stream table from the title set's attributes and the PGC's stream control) with summaries for a title picker. Internal modules hold what `@seikou/engine` plays a DVD with: the menus and first-play PGC as playlists too, an MPEG program stream reader over the VOB files with the navigation packs' PCI and DSI, the DVD virtual machine and its registers, and the subpicture decoder. It is pure TypeScript with no DOM, for Node, browsers and workers alike, and original code written from public descriptions of the format (never libdvdread or libdvdnav, which are GPL), except the subpicture decoder, which is ported from FFmpeg (LGPL-2.1-or-later, see `NOTICE`). It reads decrypted discs only (no CSS).

The reference, with an example for every function, is at [/developers/dvd](https://bluray.pages.dev/developers/dvd).

## Modules

All of it lives in `src/`. The package root exports the names listed in `public-api.txt`; every module can also be imported by path (`@seikou/dvd/<module>`), and what the root leaves out is internal and can change without notice.

| Module | What it does |
| --- | --- |
| `open-dvd.ts` (`openDvd`) | Reads and parses the VMG and every title set's IFO, with the `.BUP` fallback. |
| `model.ts` (`dvdPlaylists`) | The titles as synthetic playlists (`T01` on) and their summaries, the longest first; internally also the menus (`M<lang>-<n>`, `V<vts>M<lang>-<n>`) and the first-play PGC (`FP`), and the cells a playlist plays. |
| `language.ts` | Internal: DVD language codes as ISO 639-2/B. |
| `ifo/vmg.ts` (`parseVmg`) | `VIDEO_TS.IFO`: the titles (TT_SRPT), the first-play PGC, the VMG menu language units and attributes. |
| `ifo/vts.ts` (`parseVts`) | `VTS_nn_0.IFO`: chapters (PTT search), title PGCs, menu units, attributes, time maps, cell and VOBU address tables. |
| `ifo/pgc.ts` | Internal: program chains, the PGC information table and the menu language units. |
| `ifo/tables.ts` | Internal: TT_SRPT, VTS_PTT_SRPT, VTS_TMAPT, C_ADT and VOBU_ADMAP. |
| `ifo/attributes.ts` | Internal: video, audio and subpicture attributes. |
| `ifo/time.ts` | Internal: BCD playback times (25 and 29.97 fps) in microseconds. |
| `ps/ps-reader.ts` | Internal: the MPEG program stream reader over 2048-byte packs across the VOB files: video, AC-3, DTS, LPCM and subpicture units, and the navigation packs. |
| `ps/nav.ts` | Internal: the navigation packs' PCI (buttons, highlight colours, user operations) and DSI. |
| `ps/vob-files.ts` | Internal: where a logical sector lies among a title set's VOB files. |
| `vm/vm.ts` | Internal: the DVD virtual machine (`DvdVm`): the command set, links, jumps, calls and resume. |
| `vm/registers.ts` | Internal: the general and system parameter registers. |
| `vm/targets.ts` | Internal: where a link, jump or call goes. |
| `spu/spu-decoder.ts` | Internal: the subpicture decoder (2-bit run lengths and display control commands), ported from FFmpeg's `dvdsubdec.c`. |
| `ifo/reader.ts` (`DvdParseError`) | Bounds-checked big-endian reads; every short or malformed table throws `DvdParseError`. |

## Usage

```ts
import { readFile } from 'node:fs/promises';
import { openDvd } from '@seikou/dvd';

const dvd = await openDvd(async (path) => new Uint8Array(await readFile(`/discs/my-dvd/${path}`)));
for (const title of dvd.vmg.titles) {
  const vts = dvd.titleSets[title.vtsNumber - 1];
  console.log(title.chapterCount, vts?.attributes.audio.map((a) => a.coding));
}
```
