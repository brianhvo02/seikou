# Video CD: the on-disc structures

What `@seikou/vcd` reads, and how each fact is known. *Measured* means read from the owner's discs with
`scripts/vcd-probe.ts`: two films, each a Video CD 1.1 on two discs, each disc its own image. "A1" and "A2" are an
NTSC film, read whole; "B1" and "B2" a PAL film, of which the tables, track 1 and the first 6000 sectors of track 2
were read; *standard* names a published standard whose field layout is used as written; *FFmpeg* is
`libavformat/mpeg.c`. Nothing here comes from VCDImager, libvcdinfo or libcdio. A structure not listed under a
heading is not read.

## The image

A cue sheet and binary files (measured, all four discs):

- One `FILE "<name>" BINARY` per track, each followed by `TRACK nn MODE2/2352` and its `INDEX` lines. Track 1 has
  `INDEX 01 00:00:00`; every later track has `INDEX 00 00:00:00` and `INDEX 01 00:02:00`: its file starts with a
  pregap of 150 sectors, held in the file.
- The files follow one another on the disc with nothing between: a track's disc address is the sum of the earlier
  files' sector counts plus its index 1 (A1: tracks at disc sectors 0, 3450, 4052, 6688 from files of 3300, 602,
  2636 and 252,852 sectors; these equal the entry table's addresses for those tracks).
- B1 and B2 add a `CATALOG` line before the first `FILE`, and `INDEX 02` and later lines in the film's track: the
  chapters again (each is the entry table's address for that chapter, as a time in the file). Lines that are not
  `FILE`, `TRACK`, `INDEX` or `PREGAP` are passed over, and indexes after 1 are not used.
- Other forms (one file for every track, `PREGAP` lines for a gap not in the file, `MODE2/2336`) follow the cue
  sheet's common usage and are read; none has been seen on a Video CD here.

A raw sector is 2352 bytes (standard: ECMA-130 and the CD-ROM XA extension):

| Offset | Bytes | Holds |
|---|---|---|
| 0 | 12 | sync: `00`, ten `FF`, `00` |
| 12 | 4 | header: minute, second, frame in BCD, mode (2) |
| 16 | 4 | subheader: file number, channel, submode, coding |
| 20 | 4 | the subheader again |
| 24 | 2048 or 2324 | data: form 1 (2048, then error correction) or form 2 (2324, then 4 spare bytes) |

Submode bit `0x20` set means form 2 (measured: every pack sector has it, every file system sector lacks it). The
other submode bits seen: `0x02` video, `0x04` audio, `0x08` data, `0x40` real time, `0x01` end of record, `0x80`
end of file. Submode values seen in MPEG tracks: `0x62` video, `0x64` audio, `0x60` empty, `0xE3`/`0xE5` the last
video or audio sector, `0xF1` two closing sectors, `0x20` the 150 sectors after them. The reader uses only the form
bit; what a sector holds is told from its data.

## Track 1: the file system

ISO 9660 (standard: ECMA-119) in form 1 sectors. The primary volume descriptor is at sector 16 (`01 "CD001"`),
system identifier `CD-RTOS CD-BRIDGE` (measured, all four). Used: the root directory record at offset 156, and of
each directory record its length (0), extent (2, little-endian), size (10), flags (25; bit 1 a directory), name
length (32) and name (33; `;1` dropped). The records' system-use bytes (XA attributes) are not read.

Folders seen (measured): `VCD` (`INFO.VCD` at sector 150, `ENTRIES.VCD` at 151, 2048 bytes each), `MPEGAV`
(`AVSEQnn.DAT`: its extent is the sector of the track's first pack, 30 sectors after index 1; its size counts
2048 bytes a sector), `CDI` (a CD-i application: never read), and three text files at the root. No `PSD.VCD`,
`LOT.VCD`, `SEGMENT` or `EXT` on any of the four.

Track 1 is not only the file system: on B1 and B2 it also holds form 2 sectors with MPEG packs (a 12 s stream
belonging to the CD-i application, 917 sectors, inside one of the `CDI` files), and `CDI` has its own small
`AVSEQ01.DAT`. Neither is a track of the disc: the tracks are the cue sheet's, from track 2 on, and only
`MPEGAV` names their streams. Track 1's length differs (3300 sectors on A, 2175 on B), so nothing assumes it.

## `VCD/INFO.VCD`

Measured (all four), big-endian:

| Offset | Bytes | Holds |
|---|---|---|
| 0 | 8 | `VIDEO_CD` |
| 8 | 1 | version: 1 |
| 9 | 1 | profile: 1 (with version 1: Video CD 1.1) |
| 10 | 16 | album id (never shown or logged) |
| 26 | 2 | volumes in the set: 2 |
| 28 | 2 | this volume: 1 on A1 and B1, 2 on A2 and B2 |
| 30–55 | | zero on all four |

Version 1 with profile 0 is read as Video CD 1.0 and version 2 with profile 0 as Video CD 2.0, as public
descriptions of the format give them; neither has been seen, and any other pair is shown as plain "Video CD".

A disc with playback control has not been seen: where its sizes lie in bytes 30–55 is not established, so
`playbackControl` is told another way, from the presence of `VCD/PSD.VCD` in the file system (public descriptions
of Video CD 2.0 agree that this file holds the play sequence descriptors).

## `VCD/ENTRIES.VCD`

Measured (A1: 10 entries, A2: 9, B1: 6, B2: 5):

| Offset | Bytes | Holds |
|---|---|---|
| 0 | 8 | `ENTRYVCD` |
| 8 | 2 | `01 01` |
| 10 | 2 | entry count |
| 12 | 4 each | track number, then minute, second, frame: all four BCD |

An entry's address is absolute time: its disc sector is `(minute × 60 + second) × 75 + frame − 150`. The first
entry of each track is the track's index 1 (30 sectors before its first pack). A1's film track has eight entries,
A2's nine: its chapters.

## An MPEG track

Form 2 sectors, one pack per sector, starting at the track's sector 180 (150 of pregap, 30 empty) on every track
measured. A pack is an MPEG-1 system stream pack (standard: ISO/IEC 11172-1; FFmpeg `mpegps_read_pes_header`):

- Pack header, 12 bytes: `00 00 01 BA`, then five bytes holding `0010`, the 33-bit system clock reference in three
  parts with marker bits (90 kHz), then three bytes with the mux rate (in units of 50 bytes a second).
- Packets follow: `00 00 01`, stream id, a 16-bit length, then the MPEG-1 packet header: any number of `FF`
  stuffing bytes; an optional `01`-prefixed two-byte buffer field; then `0010` and a 5-byte presentation time,
  or `0011` and a presentation and a decoding time (10 bytes), or the single byte `0F` for neither.
- Stream ids seen: `0xBB` system header (in a track's first packs), `0xBE` padding, `0xE0` video, `0xC0` audio.

Measured on every track: mux rate 1,411,200 bit/s, and **the pack clock advances exactly 1/75 s per sector**: the
first pack's clock is 36,000 (0.4 s) and over the 252,474 sectors of A1's film the clock at the end and at nine
points between is where 75 sectors a second puts it, to the tick. A track's time is therefore
`(sector − first pack's sector) / 75`.

Video (standard: ISO/IEC 11172-2 sequence header). A: 352×240, aspect code 14, 1,150,000 bit/s; frame rate code 1
(23.976) on the film tracks and 4 (29.97) on A1's two short tracks. B: 352×288, aspect code 8, 1,151,600 bit/s,
frame rate code 3 (25). The aspect code is the height of a pixel over its width (standard: 8 is 0.9157, 14 is 1.2015). B's makes a 4:3
picture (352 / (288 × 0.9157) = 1.33); A's would make 1.22, which no television showed: a Video CD is a 4:3
picture whatever the code says, and is shown so. Audio (standard: ISO/IEC 11172-3 frame header, `FF FD B0` then the mode): Layer II,
44.1 kHz, 224 kbit/s; stereo on A, joint stereo on B. A1's first short track has no audio stream.

Where pictures and sound sit in the packets (measured, A1 and A2 read whole through the player's pipeline):

- A group of pictures' sequence header is not at the start of a packet: it lies somewhere inside a stamped video
  packet's data, so a reader that wants one looks through each packet, not only at its first bytes.
- Every entry of the entry table has a sequence header close after it: for all 19 entries of A1 and A2 one is found
  within three sectors of the entry's address. A seek to an entry therefore starts on a picture that decodes alone.
- A video packet's stamp is its first picture's; successive stamps are at most 42 ms apart (one picture at 23.976).
- An audio packet holds up to four frames and carries one stamp: successive stamps are up to 104.5 ms apart.

A sync word alone does not find an audio frame: `FF Fx` turns up inside audio data on every disc measured, so a
frame counts only when the next frame's header follows it.

## Not seen

- Video CD 2.0, playback control (`PSD.VCD`, `LOT.VCD`), segment play items, a second
  audio stream (`0xC1`), a track that is not constant rate.
- A copied disc folder (`MPEGAV/AVSEQnn.DAT` as RIFF `CDXA` files): read from the public layout of that wrapper
  (a 44-byte RIFF header, then raw 2352-byte sectors), untried on a real copy. Its entries are placed by their distance
  from the track's first entry, less the 30 empty sectors a copy leaves out.
- **Any Super Video CD.** What is read of one is what it shares with the above (the image, the file system, the
  system id `SUPERVCD` in `SVCD/INFO.SVD` at the same offsets as `INFO.VCD`'s first fields, MPEG-2 packs in
  `MPEG2/AVSEQnn.MPG` tracks). Its entry table, search index (`SEARCH.DAT`), track table (`TRACKS.SVD`) and
  subtitle streams are not read until a disc is measured.
