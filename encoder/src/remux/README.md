# remux/: copying a disc's streams into Matroska without re-encoding

A remux is an episode cut from the disc on the same frames as an encode, with the disc's video copied as it is. This area reads the coded pictures of each planned segment from the clips, cuts them to the episode's frames in decode order and hands them to the Matroska writer with their codec headers, copies AC-3, E-AC-3 and DTS frames the same way, encodes LPCM to FLAC, and names the release folder and files. `encodeEpisodes` with `remux` runs it for each episode. The design is the remux spec (§5 for the streams, §6 for the names).

## Uses

`disc/` (the clip reader and its packet range), `plan/` (the episode plan, the millisecond grid and the Episodes page's numbers and extras), `pipeline/` (the audio script and the FLAC chain), `mux/` (`muxPlan`, which an encode shares, and the Ogg FLAC reader), `@seikou/bdmv` (the transport-stream demuxer, H.264 access-unit analysis, the `avcC` record and length-prefixed samples) and `@seikou/matroska` (the track and packet types).

## Concepts

- Access units. On a Blu-ray each PES of the video PID holds one H.264 access unit, Annex B, with its PTS. A unit's frame is its PTS measured from the clip's first video frame, rounded to the nearest frame, as the planner counts frames. A field-coded (PAFF) frame's top and bottom field are two units; they are joined into one, at the first field's PTS, so there is one block per frame.
- Decode order. Units arrive in decode order, which differs from the order frames are shown (B pictures). The cut works in decode order: a segment starts at the unit showing its first frame, which must be a key frame (an IDR, or an I picture with a recovery point), and ends at the first key frame showing its end or later. Pictures shown before the start key frame (leading pictures of an open GOP) are dropped; a reference picture shown after the end is kept only when a kept picture comes after it in decode order, since that picture may refer to it.
- Refusals. An episode whose first frame (or a later segment's first frame) is not a key frame is refused with `RemuxCutError`, naming the playlist chapter it starts in (else the episode) and its time on the playlist, as in `Chapter 3 at 0:00:04.004`. The first segment's start is found before any tool starts; a later segment's is found while writing, when the partial file is removed and the command line exits with code 2 as well. Video other than H.264, and audio other than LPCM, AC-3, E-AC-3 and DTS without an extension, is refused with `RemuxUnsupportedError` (`checkRemuxable`) before anything is written. The command line exits with code 2 for both.
- A run. `encodeEpisodes` with `remux` plans every episode, then settles every file's name with `releaseFiles` before writing the first: each episode is checked, an extra's label comes from the run's own list or the Episodes page and must be a file name and fit the page's label rule, an episode needs its number from the Episodes page, and one release folder (named from the run's first episode that is not an extra) holds them all. Each episode is then written through `remuxPlan` to `<name>.mkv.partial` and renamed, so an earlier remux of the same name survives a failure, and tagged `SEIKOU_REMUX=1` beside the usual tags.
- The command line. `encode … --remux --release BASE [--tail TAIL] [--extras N=LABEL,…] --out DIR` (`cli.ts`) checks `--release`, `--tail` and the extras' labels (`checkReleasePart` and the Episodes page's label rule) and that each extras number is in `--episodes`, finds `vspipe` and `flac` with `findTools(env, { remux: true })`, and prints each written path. It refuses the encode-only options, `--nas` and `--web`; a `nas:` disc is read as for an encode, each episode remuxed on its own into the same `--out`, `--extras` numbers still counting in the whole `--episodes` list, and before the first clip is fetched every episode is checked as far as the playlist, its CLPIs and the saved choices allow (`checkRemuxRun`, `checkReleaseNames`: codecs, labels, numbers and two episodes in one file, every `{audio}` layout taken as the same), the layouts then read per episode as its clips are fetched. Not copied yet: TrueHD, DTS-HD, HEVC and Dolby Vision, MPEG-2 and VC-1; sending a remux to the NAS is a later addition, and for now `--out` can be the NAS's share mounted over SMB.
- Timestamps. Packets are numbered in decode order and timed at `videoMs` of their frame on the episode's timeline, a later clip's frames placed after the frames before them, so video blocks, chapters and subtitles share one millisecond grid. A block's time can be less than the one before it (B pictures), which Matroska allows.
- Copied audio. AC-3, E-AC-3 and DTS (coding type 0x82, no DTS-HD extension) are cut into frames by `AudioFramer` and copied one frame per block. Every frame is a decoder start point, so a segment keeps the frames whose PTS, measured from its first video frame, falls inside its planned span; the track is at most one frame off at each end (32 ms for AC-3, about 11 ms for DTS). A frame's time is the segment's start on the episode (the planned length of the segments before it) plus that PTS, rounded to the millisecond; a later segment's frame that starts before the end of the last one kept (audio of an earlier clip running past a boundary) is dropped, and a gap is left as a gap. A segment's audio is read over `segmentSpnRange` from 1 s before its first frame to 1 s after its end; at a clip's start that reaches back to the clip's first packet, where its first audio packets can lie.
- FLAC. Each LPCM stream is encoded by its own `flacChain`; the track's CodecPrivate is `fLaC` and STREAMINFO from flac's output, and once its frames are written its total samples and MD5 are set from the chain's `PcmDigest` (the writer's `finalCodecPrivate`), so `flac -t` checks the extracted track. A count that differs from flac's fails the episode; a WAV whose samples are not the FLAC's (float, or another bit depth) leaves the MD5 at 0, unknown.
- Track names. The video track takes the record's name and language, as an encode's does; without a record it is named `Video` (an encode's is then unnamed), in `und`. Audio tracks are named as an encode's are.
- Codec headers. The track is `V_MPEG4/ISO/AVC` with the `avcC` record from the first unit's SPS and PPS; each block holds the unit's NAL units behind 4-byte lengths, without access unit delimiters, filler data and MVC units. Display size comes from the SPS's sample aspect ratio, colour from its VUI.

## API

- `copyH264(plan, firstFrameUs)` resolves to `{ track, packets }`: the `VideoTrackInfo` and the `MkvVideoPacket`s of an episode planned by `planEpisodes` or `planRanges` on an H.264 playlist.
- `readAudioLayout(plan, trackIndex, codingType)` resolves to the stream's real channel layout, read from its first header where the plan starts (the STN entry says only 1, 2 or multi-channel).
- `copyAudio(plan, trackIndex, codingType)` resolves to `{ codecId, channels, packets }` for the plan's audio stream `trackIndex` when `COPIED_AUDIO` holds its coding type (`A_AC3`, `A_EAC3`, `A_DTS`).
- `remuxPlan(o, onEvent)` writes one plan's remux to `o.outPath` through `muxPlan`, with `o.tools` (`vspipe` and `flac`) for the LPCM streams; `checkRemuxable(plan, audio)` throws `RemuxUnsupportedError` for what it can't write.
- `releaseFiles({ outDir, base, tail, extras, info, episodes })` resolves to each episode's file by its number in the list; `checkReleaseNames` makes the same checks on episodes described by their playlist alone (`RemuxShape`), reading no clip; `releaseTokens`, `releasePaths`, `checkReleasePart` and `fillTail` (`release.ts`) are its parts, and `RemuxNameError` its refusal.
- `cutDecodeOrder(units, start, end, where)` is the cut rule over any units with a frame, a key flag and a reference flag; `RemuxCutError` is its refusal.

## Files

- `cut.ts`: the decode-order cut and `RemuxCutError`.
- `video-copy.ts`: reading, joining fields, cutting and timing an episode's H.264.
- `audio-copy.ts`: reading, keeping and timing an episode's AC-3, E-AC-3 and DTS frames.
- `audio-layout.ts`: the channel layout from an LPCM, AC-3, E-AC-3 or DTS stream's own headers, for `{audio}` and a copied track's Channels.
- `release.ts`: the release name's tokens, its parts' checks and the folder and file of an episode or an extra.
- `remux.ts`: one plan's remux (`remuxPlan`), the streams it refuses and a run's file names.
- Tests: `encoder/tests/remux/`, on `encoder/fixtures/disc1` (video) and `disc3` (audio); `remux.test.ts` runs whole remuxes and skips without `vspipe`, BestSource or `flac`.

## Documentation

- [Remux design (spec)](../../docs/superpowers/specs/2026-12-07-remux-design.md)
- [Matroska codec specification](https://www.matroska.org/technical/codec_specs.html), for `V_MPEG4/ISO/AVC`, `A_AC3`, `A_EAC3` and `A_DTS`
- ISO/IEC 14496-15 §5.3.3.1, the AVCDecoderConfigurationRecord
