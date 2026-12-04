# HD DVD on-disc structures

What `@seikou/hddvd` reads, and how each fact is known. **A** and **B** are the two discs measured on 2026-12-03
with `scripts/hddvd-probe.ts` (23 clips between them); *FFmpeg* is `libavformat/mpeg.c` (`mpegps_read_packet`) and
`libavcodec/dvdsubdec.c` (`decode_dvd_subtitles`) at n7.1. Nothing here comes from the HD DVD specification, which
is not public. A fact with no source is not in this file; a reader must treat what it does not list as unknown.

## Layout

| Path | What |
|---|---|
| `ADV_OBJ/VPLST<nnn>.XPL` | The playlist (XML). The highest number is the one in use. A `.BAK` beside it is not a playlist (B). |
| `ADV_OBJ/*.aca` | Menu applications. Not read. |
| `HVDVD_TS/<NAME>.EVO` | A clip's streams. |
| `HVDVD_TS/<NAME>.MAP` | The clip's time map. The playlist names the `.MAP`; its `.EVO` has the same base name (all 23 clips). |
| `HVDVD_TS/HVA00001.VTI` | Title set information. Not read. |

A disc with `HVDVD_TS` and no playlist is taken to be standard content (not seen).

## Playlist

UTF-8 with an XML declaration (A, B). Root `Playlist` in the namespace
`http://www.dvdforum.org/2005/HDDVDVideo/Playlist`. Read from it (A, B):

- `Configuration/Aperture size="1920x1080"`.
- `MediaAttributeList`: `VideoAttributeItem`, `AudioAttributeItem`, `SubpictureAttributeItem`, each `index` and
  `codec`. Codec names seen: `VC-1`, `AVC`, `MPEG-2`; `DD+`; `8bitRLC`.
- `TitleSet timeBase="60fps"`, holding an optional `FirstPlayTitle` and `Title`s (`titleNumber`, `titleDuration`,
  `displayName`, `onEnd`, `id`).
- In a title: `PrimaryAudioVideoClip` (`titleTimeBegin`, `titleTimeEnd`, `src="file:///dvddisc/HVDVD_TS/X.MAP"`,
  `seamless`, optional `clipTimeBegin`) with `Video`, `Audio` and `Subtitle` children (`track`, `streamNumber`,
  `mediaAttr`, `description`); `ChapterList/Chapter` (`displayName`, `titleTimeBegin`); `TrackNavigationList` with
  `AudioTrack` and `SubtitleTrack` (`track`, `langcode="en:01"`, `selectable`).

**Time.** `HH:MM:SS:FF` counts ticks of the time base, 60 to the "second", and one tick is one video field of
1001/60000 s, not 1/60 s: on A a clip's `titleTimeEnd − titleTimeBegin` of `01:25:15:52` (306 952 ticks) equals the
sum of its time map's durations (306 952 fields) and its timestamps' span (306 952 × 1501.5 ticks of 90 kHz)
exactly. So a title time in microseconds is `ticks × 1001000 / 60`. Only `60fps` has been seen; another time base
is not converted by guesswork.

## Time map (`.MAP`)

Big-endian. Measured on all 23 clips: the sizes sum to the EVO's length in packs, and nothing but zeros follows the
entries.

| Offset | Size | What |
|---|---|---|
| 0x00 | 12 | `HDDVD_TMAP00` |
| 0x72 | 12 | The `.VTI` name (`HVA00001.VTI`) |
| 0x180 | 4 | Offset of the entries (0x1A0 on every clip) |
| 0x184 | 2 | A clip number within the title set (1 to 11; not used) |
| 0x186 | 2 | Number of entries |

One 32-bit entry per unit (EVOBU), in file order:

| Bits | What |
|---|---|
| 31–21 | Packs up to the end of the unit's first reference picture, plus one (matches the navigation pack; not used) |
| 20–13 | The unit's duration in video fields (1001/60000 s each) |
| 12–0 | The unit's size in 2048-byte packs |

A unit's first pack is the sum of the sizes before it and its start time in the clip is the sum of the durations
before it, so a seek needs no search. Typical units are 35 fields (VC-1, film) or 30 (AVC, MPEG-2). Bytes
0x0C–0x47 of the header differ between clips and are not understood.

## Stream file (`.EVO`)

An MPEG-2 program stream in 2048-byte packs (every file is a whole number of packs). Timestamps are 90 kHz. A
seamless clip's timestamps carry on from the clip before it (A: the second feature clip starts at the first one's
end time), so time within a clip is a timestamp minus the clip's first unit's start time.

| Stream id | Sub-id | What | Source |
|---|---|---|---|
| 0xBB | | System header; with the three 0xBF packets after it, a navigation pack, the first pack of each unit | A, B |
| 0xBF | 0x04, 0x00, 0x01 | Navigation data (below) | A, B |
| 0xBF | 0x80 | Unknown, in runs at the end of some clips; skipped | A, B |
| 0xBE | | Padding | A, B |
| 0xE0–0xEF | | Main video, MPEG-2 (0xE0 on A and B) or AVC with access unit delimiters (0xE2 on B): told apart by the first start codes | A, B |
| 0xFD | ext 0x55 | Main video, VC-1 advanced profile (starts with a sequence header `00 00 01 0F`) | A, B, FFmpeg |
| 0xFD | ext 0x56 | A second VC-1 video (picture-in-picture); not played | B |
| 0xBD | 0xC0 + n | Audio stream number n + 1 (`streamNumber` in the playlist), Dolby Digital or Dolby Digital Plus. 0xC8 on B is a secondary audio; only the playlist's stream numbers are played | A, B, FFmpeg |
| 0xBD | 0x20 + n | Subtitle stream number n + 1 | A, B, FFmpeg |
| 0xBD | 0xB0–0xBF | TrueHD | FFmpeg only |
| 0xBD | 0x88–0x8F, 0x98–0x9F | DTS | FFmpeg only |
| 0xBD | 0xA0–0xAF | LPCM or MLP: FFmpeg has to probe; not played | FFmpeg only |

The 0xFD extension is the 7-bit `stream_id_extension` of the PES extension (`PES_extension_flag_2`).

**Private stream 1 payload.** The sub-id byte, then for audio three bytes as on a DVD (a frame count and a 16-bit
pointer to the first frame that starts in the packet; A, B: `C0 02 00 01`, then the `0B 77` sync word), four for
TrueHD (FFmpeg). A subtitle has only the sub-id byte.

**Navigation pack.** Offsets into each 0xBF packet's payload, the sub-id at 0 (A, B):

- Sub-id 0x04 (257 bytes): 3, u32, the unit's start time (equals the unit's first video timestamp on the units probed; the
  time map's time for a unit was seen 50 ms, three fields, before its first video timestamp at one unit of twenty
  tried on A, as a unit opening with pictures shown before its first stamped one would give). A's VC-1 stamps one
  video packet in each unit, B's AVC one picture in about twelve.
- Sub-id 0x01 (755 bytes): 1, u32, the pack's clock; 5, u32, this pack's number in the file; 9, u32, the unit's last
  pack relative to this one (its size minus one); 45, u32, the clip's first start time; 49, u32, the clip's end time.
- Sub-id 0x00 (977 bytes): zeros.

## Subtitles (`8bitRLC`)

One unit spans several packets and begins at a packet with a timestamp. Its first bytes (A, B): `00 00`, then a
u32 size of the whole unit, then a u32 offset of its command sequence. The two zero bytes are how FFmpeg tells this
from a DVD subpicture (16-bit size and offsets). The commands and the run-length coding are FFmpeg's
(`decode_dvd_subtitles`: 4-byte offsets, command 0x83 a 256-entry YCbCr palette, 0x84 256 alphas, 0x85 the
rectangle, 0x86 the two field offsets; `decode_rle` with `is_8bit`).

## Not seen

Standard content discs, disc images, other audio codecs than Dolby's, a time base other than `60fps`, 50 Hz
material, angles, and clips whose `clipTimeBegin` is not zero.
