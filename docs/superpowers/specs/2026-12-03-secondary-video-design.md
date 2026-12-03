# Secondary video and audio (picture-in-picture)

Date: 2026-12-03. Status: built; waiting for the owner's check on real discs.

## What it is

A Blu-ray may carry a second, small video (a picture commentary, a storyboard) with a secondary audio track, shown
in a window over the main video. Profile 1.1 players must support it. libbluray keeps the registers and parses the
playlist's metadata but draws and mixes nothing, so decoding, placing, keying and mixing are Seikou's own.

Goals:

1. The window shows where the playlist puts it, when the disc or the viewer turns it on.
2. It is switched three ways, as on a player: by an HDMV program (SET_SEC_STREAM), by BD-J (`PiPControl`, which
   libbluray's Java implements as writes to PSR14) and by the viewer (a PiP control, as a player's PiP key).
3. Turning the window on or off never re-reads or pauses.
4. Secondary audio is mixed into the primary audio under the same register, with its own viewer control.

Non-goals: asynchronous picture-in-picture from a clip of its own (sub-path type 6), PiP subtitles (PiP PG and
TextST), picture-in-picture at a NAS quality level (levels drop the secondary streams), DVD.

## What discs hold

A survey of the owner's library (139 playlists with secondary video, 174 windows) fixed the scope: every window is
synchronous and carried in the main clip (sub-path type 7, STN stream type 3, PID 0x1B00 or 0x1B01), on the main
path's timeline, with one place for its whole length, nearly always unscaled, and with a luma key (upper limit 0 to
7). The video is 480p H.264 or VC-1; secondary audio, where there is one, is DTS Express on PID 0x1A00.

## Sources

The BD-ROM specification is not public. What is used:

- libbluray (commit `448f896`): the STN table's secondary entries, sub-paths, the playlist's picture-in-picture
  metadata (`_parse_pip_metadata_extension`), PSR14's layout (`_set_sec_stream`, `PiPControlImpl`,
  `SecondaryAudioControlImpl`) and the user operation masks.
- Panasonic US 7,873,264 B2 for a sub play item's synchronisation fields (its start on the play item's time axis).
- Player manuals (Oppo UDP-203, Panasonic DP-UB820, Sony X800M2) for the viewer's controls and the secondary audio
  setting; see `docs/real-player-audit.md`.

## Design

- **Parser** (`packages/bdmv/src/mpls-parser.ts`): `Mpls.pipMetadata`, from the extension data's entry 1.1, ported
  from libbluray. A broken extension reads as none.
- **Windows** (`packages/engine/src/pip/pip-window.ts`, pure): one `PipWindow` per sub play item of a type 7
  sub-path and secondary video stream that names it. It opens at the sub play item's synchronisation time in its
  play item and lasts the sub play item's length. Its places come from the metadata block for that play item and
  stream; without one it sits unscaled at the top left. The window's rectangle is in pixels of the main picture:
  the secondary picture's coded size times the scale (1 unscaled, 2 half, 3 a quarter, 4 one and a half, 5 the whole
  main picture).
- **Reading** (`playback/pipeline.ts`): every secondary video and audio stream of the play item that lies in its
  own clip is read with it and handed to `secondaryVideo` and `secondaryAudio` sinks, tagged with its STN number.
- **Decoding** (`pip/secondary-video.ts`): `SecondaryVideo` keeps the selected stream's units from the last random
  access point at or before the clock, and decodes nothing while the window is off. Turning it on decodes from that
  point and presents from the clock on, so the window opens within a few frames and nothing is re-read. H.264 goes
  to a second WebCodecs decoder, in software where the browser has one (below); VC-1 and MPEG-2 to a second WASM
  decoder worker.
- **Register**: the player reads PSR14 every tick: bit 31 is the display flag, bits 8 to 15 the secondary video
  stream number. The window shows while the flag is set and a window of that stream is open at the picture on
  screen. `setSecondaryVideo` (the viewer) writes the flag, and selects the first stream with a window when the
  register names none; it is refused under the `secondaryVideoEnableDisable` mask.
- **Drawing** (`render/compositor.ts`): `drawSecondaryVideo` draws the frame over the main video, under PG, text, IG
  and BD-J. On the element path it is drawn on the overlay canvas over the page's video element.
- **Luma key** (`pip/luma-key.ts`): pixels whose luma is no higher than the metadata's limit are transparent. The
  limits are below video black, so the key must see the decoded Y plane, not RGB: the compositor copies the frame's
  planes (`VideoFrame.copyTo`), which takes a moment, so a keyed frame shows one draw after it was picked; until then
  the last keyed frame stays.
- **Page**: event `secondaryVideo { available, shown }`; snapshot `secondaryVideoAvailable`, `secondaryVideoShown`;
  `setSecondaryVideo(on)` and `toggleSecondaryVideo()`; a **PiP** button while a window is available, and the `I` key.

## Approaches considered

1. **Read the secondary PIDs only while the window is on** (a re-read on every toggle, as an audio switch is).
   Simple, but each toggle refills, where a player switches at once.
2. **Always read them, decode only while on, keep the encoded units since the last random access point (chosen).**
   The streams are about a megabit; nothing is decoded while off; a toggle costs nothing.
3. **Always decode.** A second decoder running for a window nobody watches.

## Secondary audio

Bits 0 to 7 of PSR14 select the secondary audio stream and bit 30 turns it on.

- **Codecs**: DTS Express (every secondary audio stream in the owner's library) and Dolby Digital Plus. DTS Express
  is extension substream frames with no core, one per PES packet (`FramerKind` `'dtsexpress'`), decoded by FFmpeg's
  DTS decoder in `audio.wasm` (its LBR part), which on one of the owner's streams gives FFmpeg's own output. Dolby
  Digital Plus goes through the E-AC-3 path the primary audio uses.
- **Mixing** (`audio/audio-writer.ts`): the audio ring only takes what comes after what it holds, so the secondary
  PCM is added to the primary before the ring. While secondary audio is on, a primary chunk waits until the
  secondary PCM reaches its end, or until reading is 0.5 s past it (no secondary audio lies there), or reading
  ends. Waiting chunks don't count as queued, so reading never stalls on them. The secondary PCM is brought to the
  output's channels by the same matrix rules and added at its own level. Menu sounds are mixed after, as before.
- **Player**: the session lists the secondary audio streams its play items carry in their own clips. PSR14 is read
  every tick; a change of the flag or the stream is a re-read at the current time, as a primary audio switch is
  (the ring holds up to 2 s already mixed). The decoder is loaded before the read starts. A stream that can't be
  decoded is left out for the playlist, with a log line.
- **Page**: event `secondaryAudio { available, on }`; snapshot `secondaryAudioAvailable`, `secondaryAudioOn`;
  `setSecondaryAudio(on)` and `toggleSecondaryAudio()`; a **2nd audio** button and the `O` key, refused under the
  `secondaryAudioEnableDisable` mask. The viewer's PiP key does not turn the sound on, as on players, whose PiP and
  secondary audio keys are separate; a disc's menu usually sets both.

Approaches: (1) mix in the AudioWorklet from a second ring, which would switch at once but doubles the shared
buffers and the clock's bookkeeping for a rarely used stream; (2) mix before the ring and re-read on a change
(chosen); (3) mix before the ring and let a change be heard up to 2 s late with no re-read, which is neither prompt
nor honest about what the button shows.

Found on the way: a seek left chunks of the old position in the writer's queue while the ring's discard was
awaited, and a tick in between wrote them into the emptied ring. `AudioWriter.stop()` now drops them first.

## Decisions for the owner to check

- **Firefox draws an H.264 window whole.** Its WebCodecs frames arrive converted to RGB, where luma below black is
  gone, so the key can't be applied and the keyed-out area shows black. Chrome and Safari key it; VC-1 windows are
  keyed everywhere (the WASM decoder's frames have their planes).
- **The window's size is the secondary picture's coded size** (720×480 unscaled), not a size corrected for its pixel
  shape: on the library's discs the unscaled window at (1125, 525) then ends 75 px from both the right and the
  bottom edge of a 1920×1080 picture.
- **PSR14's size field (bits 24 to 27) is ignored**; the metadata's scale is used. No public source gives its values.
- **PSR14 is not validated at a play item** (no "playback condition changed" procedure is known for it): a stream
  number with no window simply shows nothing.
- **Over HDR video** the window would be drawn at the overlays' graphics white. No disc in the library has both.
- **At a quality level** there is no picture-in-picture and no secondary audio: play at Original.
- **Secondary audio has no player setting and no ducking.** Players mix it only when their "BD secondary audio"
  setting is on (it costs them their bitstream output, which a browser never has), and may lower the film's sound
  by the streams' mixing metadata. Seikou follows PSR14 alone and adds the stream at its own level.
- **A secondary audio change refills briefly**, where a player changes at once.
- **The disc's list of primary streams a secondary stream may be mixed with is not checked.**
- **BD-J's `PiPControl` position and full-screen calls** do nothing (unimplemented in libbluray's Java).

## Tests

`mpls-parser.test.ts` (metadata), `pip/pip-window.test.ts` (windows, places, rectangles, the key),
`render/compositor.test.ts` (placement, keyed and whole draws), `player.test.ts` "Player picture-in-picture" (the
viewer's toggle, SET_SEC_STREAM, a seek, the mask), `tests/e2e/secondary-video.spec.ts` on `fixtures/synthetic/disc-pip`
(`scripts/make-pip-disc.ts`): the button, the `I` key, the disc's own command and the key, in three browsers.
Secondary audio: `audio-frames.test.ts` (DTS Express framing), `audio-writer.test.ts` (the mix, the waits, `stop`),
`player.test.ts` "Player secondary audio" (the fixture's Dolby Digital Plus tone heard in the output with the real
decoder; SET_SEC_STREAM and the mask), the controller and key tests, the **2nd audio** button in `secondary-video.spec.ts`, and
a local-only comparison of DTS Express decoding with FFmpeg (`lossless.test.ts`, on a stream in `fixtures/local/`).
