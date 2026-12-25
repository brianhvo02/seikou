# Super Audio CD images: the on-disc structures

What `@seikou/sacd` reads, and how each fact is known. *Measured* means read from the owner's images with
`scripts/sacd-probe.ts` on 2026-12-04: **A** is a single disc whose sound is DST, with a stereo and a multichannel
(5.1) area; **B1** and **B2** are the two discs of one release, plain DSD, stereo only. Sector numbers, times and
counts that would identify a release are given here relative to the structures they lie in, or rounded. The probe masks every run of
text before printing, so the text structures below are known by their offsets, lengths, counts and types, never
by their content. *Public description, unverified* marks a fact taken from public descriptions of the format and
not confirmed by the measurements; nothing here comes from sacd-ripper, libsacdread or any other SACD reader. A
field not listed is not read, and the fields under "Not established" stay unread until a disc settles them.

All numbers in tables are big-endian. A *time* is three bytes, minutes, seconds and frames, in binary (not BCD), at
75 frames a second (measured: a frame byte reaches 0x4a = 74, a seconds byte 0x3b = 59). A sector is 2048 bytes and
a sector number counts from the start of the image.

## The image

- The size is a whole number of 2048-byte sectors (A, B1, B2), and the image is not a UDF volume.
- Sectors 500 to 509 are zero; sector **510** starts with `SACDMTOC` (the master table), sectors 511 to 518 with
  `SACDText`, 519 with `SACD_Man`. Sectors 520 to 529 and 530 to 539 repeat 510 to 519; the master tables at 520
  and 530 are byte for byte equal to 510's (A, B1, B2). Sectors 540 to 543 are zero.
- The stereo area's table starts at 544 on all three.

`isSacdImage` checks only the size and the signature at sector 510.

## The master table (sector 510)

| Bytes | Holds | How known |
|---|---|---|
| 0-7 | `SACDMTOC` | measured |
| 8-9 | `01 14` on all three (a format version, 1.20) | measured; not read |
| 16-17, 18-19 | 1 and 1 on all three, **B1 and B2 included** | measured; public description: album set size and sequence number. They do not tell B1 from B2, so they are not read |
| 24-39 | 16 bytes of text on A; zero on B1 and B2 | measured; public description: the album catalogue number |
| 40-43 | `01 00 00 05` on A; zero on B1 and B2 | measured; public description, unverified: album genre (table, genre). Not read |
| 64-67 | first sector of the stereo area's table (544 on all three) | measured |
| 68-71 | first sector of its copy: the sector after the area's last sound sector | measured on all three; each copy equal to the table byte for byte |
| 72-75, 76-79 | the same for the multichannel area; zero when there is none | measured: on A the table lies after the stereo area's copy (with a gap), its copy after its own last sound sector; zero on B1 and B2 |
| 80 | `0x80` on all three | measured; not established |
| 84-85, 86-87 | the two area tables' lengths in sectors (A 40 and 40; B1 and B2 8 and 0) | measured |
| 88-103 | 16 bytes of text on A, equal to bytes 24-39; zero on B1 and B2 | measured; public description: the disc catalogue number |
| 104-107 | `01 00 00 05` on A, as at 40; zero on B1 and B2 | measured; not read |
| 120-123 | a two-byte year, a month and a day, plausible on all three | measured; not read |
| 128 | the number of text channels: 1 on all three | measured |
| 136-137, 138 | the first text channel's language (`en`) and character set code (1) | measured on all three |

The catalogue number is the text at 24-39, with 88-103 the same on the one disc that has one; trailing spaces and
zeros are not part of it. A blank number is zero bytes (B1, B2). Whether it matches the release's catalogue number
in MusicBrainz or Discogs is untried.

## The master text (`SACDText`, sectors 511 to 518)

Only sector 511 carries text on all three; 512 to 518 hold their signature and zeros (measured). One sector per text
channel is the public description, unverified (only one channel was seen).

From byte 16, sixteen two-byte offsets, counted from the start of the sector; zero means no text. At an offset, the
text runs to a zero byte; texts are packed one after another with no type byte and no alignment (measured: on A the
eight texts end exactly where the next offset begins). Seen set:

| Offset at byte | A | B1, B2 | What |
|---|---|---|---|
| 16 | set | zero | the album title: equal to 32's text on A, and part of the image's file name |
| 18, 20, 22 | set | zero | equal to 34, 36 and 38's texts on A. Not read |
| 32 | set | set | the disc title: part of the image's file name on A and B2 (not on B1) |
| 34 | set | set | not established (public description, unverified: the disc artist). Not read |
| 36, 38 | set | zero | equal to the texts the area table names at its bytes 144 and 146 on A. Not read |

So the album's title is the text at the offset in byte 16, or, where that is zero (B1, B2), byte 32's. "Part of the
file name" is the probe's yes-or-no comparison of the text, folded to lower case, with the image's name; it compares
only texts of six bytes or more (every master text here is 11 or more), so a short text cannot match by chance. Every text
byte seen is below 0x80, under character set code 1; no other code was seen, and text in another code is not decoded.

## An area table (`TWOCHTOC` or `MULCHTOC`)

| Bytes | Holds | How known |
|---|---|---|
| 0-7 | `TWOCHTOC` (stereo) or `MULCHTOC` (multichannel) | measured |
| 8-9 | `01 14`, as the master table's | measured; not read |
| 10-11 | the table's length in sectors, as in the master table (8 on B; 40 on A) | measured |
| 16-19 | A stereo 296960, A 5.1 634880, B 716800: 145, 310 and 350 sectors a second | measured; looks like the area's maximum rate. Not read |
| 20 | the sampling rate code: **4 on all three** (2.8224 MHz, 64 × 44.1 kHz) | measured. An earlier reading put it at byte 16, which is the top byte of 16-19 |
| 21 | the frame format: **0 on A (DST, both areas), 2 on B1 and B2 (plain DSD)** | measured |
| 32 | the channel count: 2, and 6 on A's multichannel area | measured |
| 33, 34 | `00 02` in every stereo area, `04 06` in A's multichannel area | measured; not established |
| 64-66 | the area's playing time: the number of frames in the area as a time (on B1, a time of the form mm:ss:ff whose last frame is stamped one frame less) | measured |
| 69 | the track count: the same in both of A's areas, and one count on each of B1 and B2 | measured |
| 72-75, 76-79 | the first and last sound sectors | measured: the first is the sector after the table (or, on A, after the access lists and texts' sectors past it), the last the sector before the table's copy |
| 80 | the number of text channels (1) | measured |
| 88-89, 90 | the text channel's language (`en`) and character set code (1), as in the master table | measured |
| 128-129 | where `SACDTTxt` is, in sectors from the table's first sector | measured: A 37, B1 and B2 5 |
| 132-133 | where `SACD_ACC` is, the same way; zero when the area has none | measured: A 5, B1 and B2 0 |
| 144-151 | four two-byte offsets to texts in the table's own first sector | measured: A sets two (equal to the master's texts at 36 and 38), B one. Not read |

The sectors of the table after the first, from its start (measured on all three areas):

| Sector | Signature | Holds |
|---|---|---|
| +1 | `SACDTRL1` | the track sectors |
| +2 | `SACDTRL2` | the track times |
| +3 | `SACD_IGL` | from byte 8, 12 bytes per track. Codes; never read |
| +4 | none | zero on B1 and B2; on A, from byte 1024, four bytes per track, each equal to the master table's bytes 40-43. Not read |
| +5 | `SACD_ACC` on A, `SACDTTxt` on B | see below |
| TTxt + 2 | none | the track texts (`SACDTTxt`'s offsets point here) |

On A the access list's main list fills +5 to +18, +19 and +20 are zero, a second list is at +21, +22 to +36 are
zero, `SACDTTxt` is +37, +38 zero and the texts +39, the last sector of the 40. On B, `SACDTTxt` is +5, +6 zero and the texts
+7, the last of the 8.

### `SACDTRL1`: where each track is

After the 8-byte signature, one four-byte sector number per track from byte 8 (255 slots; unused slots zero), then
from byte 1028 (8 + 4 × 255) one four-byte length in sectors per track. Measured on every track of the four areas:

- A start is an **image** sector: the sector holding the first byte of the frame at the track's `SACDTRL2` start
  time (on B1 the first is the area's first sound sector + 700: two seconds of plain DSD at 350 sectors a second).
  For example (made-up values, in the form the list takes): entries 1300, 52000 and 90300 for a plain DSD area
  whose sound starts at 552.
- Start + length − 1 is the sector holding the last byte of the track's last frame, with one exception: on B2,
  where a track's last frame ends exactly at the end of a sector, the length counts one sector more (the next
  track's first). For the last track it is the area's last sound sector. Lengths are not needed to play: a track
  runs to the next track's start time.

### `SACDTRL2`: when each track is

From byte 8, one entry per track: a time and a fourth byte; from byte 1028, one entry per track in the same form:
the track's duration. The fourth byte of every entry is zero on all three images (not established). Measured:

- The first track starts at 00:02:00 on all three: the area's first two seconds belong to no track.
- On B1 and B2, each track's start plus its duration is the next track's start, and the last track's end is the
  area's playing time (to the frame).
- On A, a track's start plus its duration falls short of the next track's start by a few seconds (two to five): the
  pause between tracks belongs to neither track. The pause is in the sound like any other frames.
- Both of A's areas have the same times; their sectors differ.

### `SACDTTxt` and the track texts

`SACDTTxt` holds, from byte 8, one two-byte offset per track, counted in bytes from the start of the `SACDTTxt`
sector; the first is `0x1000` on all three, which is the sector two after it. At an offset (measured on every entry
of the four areas):

| Bytes | Holds |
|---|---|
| 0 | the number of items |
| 1-3 | zero |
| then, per item | a type byte, the text, a zero byte, then zero bytes to the next multiple of four (from the offset's start) |

Each track's items end exactly at the next track's offset. Types seen: 1 and 2 on A; 1, 2 and 4 on B1 and B2. Type 1
is present on every track, and its text differs on every track of every area: it is read as the **track title**
(public description: title). Type 2's text is one and the same on every track of each disc; type 4 one (B1) or two
(B2) texts: public description, unverified, performer and composer. Only type 1 is read. Both of A's areas have the
same offsets and lengths.

### `SACD_ACC`: the access list (DST areas only)

Measured on both of A's areas (B has none):

| Bytes | Holds |
|---|---|
| 0-7 | `SACD_ACC` |
| 8-9 | the number of entries: the area's frames ÷ 60, rounded up (the same in both areas) |
| 10 | the interval in frames: 60 |
| 11-15 | zero |
| 16 on | five bytes per entry, entry *i* for the frame at time *i* × 60 |

In an entry, bytes 2-4 are the sector holding the first byte of that frame: true of all 17 entries checked in each
area (the first eight, five spread through, and the last two). Byte 0 is 0 or 0x80 (one entry in the stereo area,
two in the 5.1 area have 0x80); byte 1 takes small values (0 to 0x1b in the entries printed). What bytes 0 and 1 mean is not established,
nor the second list 16 sectors after the signature (three-byte numbers). The main list ends inside its 14th sector
(sector +18 of the table).

## Sound sectors

Every sector from an area's first to its last sound sector:

| Bits of byte 0 | Holds |
|---|---|
| 7-5 | the number of packets (1 to 7) |
| 4-2 | the number of frame starts in the sector (0 to 7) |
| 1 | zero in every sector read |
| 0 | 1 when the area is DST, 0 for plain DSD |

Then two bytes per packet:

| Bits | Holds |
|---|---|
| 15 | a frame starts with this packet |
| 14 | zero in every packet read |
| 13-11 | the kind: 2 sound, 3 padding (B), 7 once, in the last sector of B1's and of B2's area |
| 10-0 | the length in bytes |

Then one entry per frame start, in the order of the packets that start a frame: a time (the frame's own; consecutive
frames' times step by one in every walk), and on a DST area a fourth byte. The packets' bytes follow, in order.

- Header and packets fill the sector (2048 bytes) except in 11 of the 400 sectors walked on A's stereo area (the
  four printed hold seven packets of 14-byte frames, in the first two seconds) and in A's last sector of each area;
  the rest is not part of a packet. A reader takes the packets' lengths, not the sector's, as the end.
- B's last sound sector ends with a packet of kind 7 that starts a frame stamped `FF FF FF`: not a sound frame.
- A DST entry's fourth byte: bits 6-2 are **the number of sectors the frame spans**, from the sector holding its
  first byte to the one holding its last (equal on all 355 stereo and 99 multichannel frames walked; 0x08 is 2
  sectors, 0x0c 3, 0x16 5, 0x1a 6). Bit 1 is 0 in the stereo area and 1 in the 5.1 area (not established); bits 7
  and 0 are zero.

**Plain DSD** (B1, B2): every sector is a padding packet then sound; a frame is 9408 bytes (two channels of 4704,
byte-interleaved, most significant bit first: measured by decoding a stretch through FFmpeg), 75 frames a second, so
three frames fill fourteen sectors (2016 bytes of sound each) and frame *n* starts in sector
first + ⌊14 *n* ÷ 3⌋ (true of every track start on B1 and B2).

**DST** (A): frames vary from 14 to 3518 bytes in the stereo walk (an earlier probe saw up to 3836) and 7613 to 9287
in the 5.1 walk, and run across sectors with no padding packets. A time is found through the access list and then
by walking the frames from the entry's sector.

## Not established

Left unread until a disc settles them:

- Master table bytes 8-9, 16-19 (set size and number: 1 and 1 on both discs of a two-disc release), 40-43 and
  104-107 (genre), 80, 120-123 (a date), and the text offsets at 18 to 22 and 34 to 46.
- Text channels beyond the first, the master text sectors 512 to 518, and character set codes other than 1.
- Area table bytes 16-19, 33, 34, 144-151 (texts), and sector +4 (four bytes per track on A only).
- The fourth byte of `SACDTRL2` entries (zero everywhere seen).
- `SACD_ACC` bytes 0 and 1 of an entry, and the second list after the main one.
- Bit 1 of a DST entry's fourth byte, and packet kind 7.
- `SACD_IGL` and `SACD_Man`: never read.
- Seen on no image: plain DSD in 5.1, frame format 3 (plain DSD in another packing), a sampling rate code other than
  4, areas whose tracks don't line up, more than one text channel, an image that was never decrypted.
