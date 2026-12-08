# remux/: copying a disc's streams into Matroska without re-encoding

A remux is an episode cut from the disc on the same frames as an encode, with the disc's video copied as it is. This area reads the coded pictures of each planned segment from the clips, cuts them to the episode's frames in decode order and hands them to the Matroska writer with their codec headers. The design is the remux spec (§5.2 for video).

## Uses

`disc/` (the clip reader and its packet range), `plan/` (the episode plan and the millisecond grid), `@seikou/bdmv` (the transport-stream demuxer, H.264 access-unit analysis, the `avcC` record and length-prefixed samples) and `@seikou/matroska` (the track and packet types).

## Concepts

- Access units. On a Blu-ray each PES of the video PID holds one H.264 access unit, Annex B, with its PTS. A unit's frame is its PTS measured from the clip's first video frame, rounded to the nearest frame, as the planner counts frames. A field-coded (PAFF) frame's top and bottom field are two units; they are joined into one, at the first field's PTS, so there is one block per frame.
- Decode order. Units arrive in decode order, which differs from the order frames are shown (B pictures). The cut works in decode order: a segment starts at the unit showing its first frame, which must be a key frame (an IDR, or an I picture with a recovery point), and ends at the first key frame showing its end or later. Pictures shown before the start key frame (leading pictures of an open GOP) are dropped; a reference picture shown after the end is kept only when a kept picture comes after it in decode order, since that picture may refer to it.
- Refusals. An episode whose first frame is not a key frame is refused with `RemuxCutError`, naming the chapter (else the episode, or for a later segment the play item) and the time in the play item. The command line exits with code 2.
- Timestamps. Packets are numbered in decode order and timed at `videoMs` of their frame on the episode's timeline, a later clip's frames placed after the frames before them, so video blocks, chapters and subtitles share one millisecond grid. A block's time can be less than the one before it (B pictures), which Matroska allows.
- Copied audio. AC-3, E-AC-3 and DTS (coding type 0x82, no DTS-HD extension) are cut into frames by `AudioFramer` and copied one frame per block. Every frame is a decoder start point, so a segment keeps the frames whose PTS, measured from its first video frame, falls inside its planned span; the track is at most one frame off at each end (32 ms for AC-3, about 11 ms for DTS). A frame's time is the segment's start on the episode (the planned length of the segments before it) plus that PTS, rounded to the millisecond; a later segment's frame that starts before the end of the last one kept (audio of an earlier clip running past a boundary) is dropped, and a gap is left as a gap. A segment's audio is read over `segmentSpnRange` from 1 s before its first frame to 1 s after its end; at a clip's start that reaches back to the clip's first packet, where its first audio packets can lie.
- Codec headers. The track is `V_MPEG4/ISO/AVC` with the `avcC` record from the first unit's SPS and PPS; each block holds the unit's NAL units behind 4-byte lengths, without access unit delimiters, filler data and MVC units. Display size comes from the SPS's sample aspect ratio, colour from its VUI.

## API

- `copyH264(plan)` resolves to `{ track, packets }`: the `VideoTrackInfo` and the `MkvVideoPacket`s of an episode planned by `planEpisodes` or `planRanges` on an H.264 playlist.
- `copyAudio(plan, trackIndex, codingType)` resolves to `{ codecId, packets }` for the plan's audio stream `trackIndex` when `COPIED_AUDIO` holds its coding type (`A_AC3`, `A_EAC3`, `A_DTS`).
- `cutDecodeOrder(units, start, end, where)` is the cut rule over any units with a frame, a key flag and a reference flag; `RemuxCutError` is its refusal.

## Files

- `cut.ts`: the decode-order cut and `RemuxCutError`.
- `video-copy.ts`: reading, joining fields, cutting and timing an episode's H.264.
- `audio-copy.ts`: reading, keeping and timing an episode's AC-3, E-AC-3 and DTS frames.
- Tests: `encoder/tests/remux/`, on `encoder/fixtures/disc1` (video) and `disc3` (audio).

## Documentation

- [Remux design (spec)](../../docs/superpowers/specs/2026-12-07-remux-design.md)
- [Matroska codec specification](https://www.matroska.org/technical/codec_specs.html), for `V_MPEG4/ISO/AVC`, `A_AC3`, `A_EAC3` and `A_DTS`
- ISO/IEC 14496-15 §5.3.3.1, the AVCDecoderConfigurationRecord
