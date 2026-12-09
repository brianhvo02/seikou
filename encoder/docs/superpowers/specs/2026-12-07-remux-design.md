# Encoder remux: Design

Date: 2026-12-07. Status: the command line (§6.1 to §6.3) and the app stage (§6.4) are built; the two-disc follow-up (§8) is not.

## 1. Intent

The encoder makes AV1 and Opus episodes. The owner also keeps remuxes: episodes cut from a Blu-ray playlist with the disc's video untouched and its lossless audio kept lossless, plus the same fansub ASS, fonts, disc PGS, chapter names and track names the encoder already puts in its MKVs. Today those are made by hand with other tools. This adds a remux output to the encoder, so the grouping, subtitle line-up and naming the owner already does in the app produce a remux as well as, or instead of, an encode.

The remuxes are for keeping, not for Seikou to play: nothing in Seikou's player or NAS changes.

The owner's existing remuxes set the format (§4). One disc per remux is the first stage; adding audio and PGS from a second disc of the same show (a US release's dub beside a Japanese release's video) is the follow-up (§8).

## 2. Goals, non-goals, anti-goals

Goals:

- A remux of a chapter-range episode from one disc, on the same frames and samples an AV1 encode of that episode covers, so everything the helper lined up and the Episodes page named applies unchanged.
- Video copied bit for bit (H.264 and HEVC, a UHD disc's Dolby Vision enhancement layer and metadata included).
- LPCM written as FLAC at its own bit depth, channel count and rate; every other audio stream copied as is: Dolby TrueHD (Atmos included), DTS-HD Master Audio (DTS:X included), DTS-HD High Resolution, DTS, AC-3, E-AC-3. (Owner: "copy those as is".)
- The release laid out as the owner lays it out by hand: a season folder, episodes in it, creditless openings and endings and other extras in its `Extras/` (owner's decision, §6).
- Available from the command line (`encode --remux`) and from the app (a profile setting, so it goes through the queue like an encode).
- Names in the owner's release style (§4.1) from the name pattern.

Non-goals:

- Playing remuxes in Seikou, uploading them to the NAS's Encodes library, or packaging them for the web player (`--web`). WebM can't carry these codecs, and the player's Encodes path reads only AV1 and Opus.
- MPEG-2 and VC-1 video. They are refused with a clear message in this stage (§5.2).
- Release names for encodes: they keep `--name`.
- A second disc's streams (§8).
- Sending remuxes to the NAS in this stage. A remux goes to a folder this machine can write: a local one, or the NAS's share mounted over SMB (`--out /Volumes/<share>/Remux`), which puts it on the NAS as it is written. Uploading through Seikou's server is a later stage (§8.1).

Anti-goals (a failure even if it runs):

- Video that is re-encoded, or audio that is lossy where the disc's was lossless.
- An episode whose first frames are undecodable, or whose subtitles drift from where the helper put them.
- New dependence on ffmpeg or MKVToolNix: the encoder deliberately reads discs with `@seikou/bdmv` and writes Matroska with `@seikou/matroska`.
- Real titles from the owner's library in the repo (fixtures and tests use made-up names, as everywhere).

## 3. Approaches

- **A. Built into the encoder (chosen by the owner).** Video demuxed from the M2TS by `@seikou/bdmv` and written as is; LPCM through the existing BestSource decode into the `flac` command-line tool in place of opusenc; other audio demuxed and copied. `@seikou/matroska`'s writer learns the new codecs. Cuts come from the planner, so they match the encode exactly. Costs the most new code (codec headers, decode-order timestamps), and the generalised writer is what the two-disc follow-up needs too.
- **B. mkvmerge.** Splits the playlist at chapters and the encoder adds FLAC, subtitles and tags. Faster to a first file, but mkvmerge picks its own split points and timestamps, so the helper's retiming would need checking per episode, and it adds MKVToolNix to a pipeline built to need none.
- **C. ffmpeg.** Ruled out: the encoder avoids it by design.

## 4. What a remux holds

### 4.1 The owner's format

Measured on the owner's remuxes (names here are made up):

```
Lantern.Road.S02.1080p.BluRay.Remux.FLAC2.0.H.264-grp/
  Lantern.Road.S02E01.1080p.BluRay.Remux.FLAC2.0.H.264-grp.mkv
  …
  Extras/
    Lantern.Road.S02.NCOP1.1080p.BluRay.Remux.FLAC2.0.H.264-grp.mkv
```

- Video: the disc's H.264, copied.
- Audio: every stream kept, commentaries included, as 24-bit FLAC from 24-bit LPCM.
- Subtitles: fansub ASS tracks with their fonts, then the disc's PGS.
- Chapters named (one show bilingual, "アバンタイトル (Avant Title)"; another English, "Avant"), the MKV title and track names in the same style, language tags on some shows and not others. All of that is text the owner already types in the helper's Details and the Episodes page, so the remux takes it from there unchanged.

### 4.2 Tracks, in order

1. The video track, copied (§5.2), named and tagged from the record as an encode's is; without a record it is named `Video`.
2. One audio track per stream the record keeps (every stream without a record), in the record's order: FLAC (`A_FLAC`) for LPCM; the stream's own codec for the rest (`A_TRUEHD`, `A_DTS` for DTS-HD MA, HR and plain DTS, `A_AC3`, `A_EAC3`).
3. ASS tracks, fonts and PGS exactly as an encode writes them (the encoder README's "What each MKV carries").

Chapters, title and tags as an encode's, with `ENCODER` still `seikou-encode <version>` and one more tag, `SEIKOU_REMUX=1`, so a reader can tell the two apart.

## 5. How it works

### 5.1 Where it plugs in

`encodePlan` today starts one video chain (vspipe into SvtAv1EncApp) and one audio chain per stream (vspipe, the WAV guard, opusenc) and hands their packet streams to `writeMkv`. A remux swaps the sources, not the rest:

- video: a demuxer over the planned segments' clips in place of the video chain;
- LPCM: the same vspipe script and WAV guard into `flac` in place of opusenc;
- every other audio stream: a demuxer in place of the chain.

Planning, the saved record, subtitle retiming, PGS, fonts, chapter names, tags, `.partial` files, abort, `--only`, NAS fetching of `nas:` discs and progress events stay as they are. Progress counts video frames written, as now.

### 5.2 Video

- Read each segment's clip with `@seikou/bdmv`'s M2TS reader, take the video PID's PES packets, and split them into access units (`codecs/h264-access-units.ts` already does this for H.264; HEVC needs the same).
- **Start on a key frame.** An episode's first unit must be a random access point (an IDR, or an I picture with a recovery point). Blu-ray chapter marks normally fall on one. When the planned first frame is not one, the episode is refused naming the chapter and the time, rather than starting with broken frames. Snapping back to the previous key frame would put the last frames of the episode before into this one and move every subtitle; this is the builder's to revisit only if real discs need it.
- **Cut in decode order.** An episode takes the access units from its first key frame up to, not including, the first key frame at or after its planned end (the next episode's first unit, or for a last episode, a gap or `--only`, the key frame after the planned end, else the clip's end). Units shown at or after the planned end are dropped unless a kept unit references them. Frame counts for progress come from the units written. (Designer's call.)
- **Open GOPs.** A key frame's leading pictures (shown before it, decoded after it, referencing the GOP before) are dropped from the episode that starts there: they would be undecodable and carry timestamps before 0. The episode before does not get them either, since it would need the next key frame to decode them, so it ends up to two or three frames short of the encode at its end, the last kept frame shown a little longer. A closed-GOP boundary (the usual case at Blu-ray chapter marks) is exact. The builder measures how often this happens on the owner's discs. (Designer's call.)
- **Field-coded H.264 (PAFF).** Two fields coded as separate access units are written as one block, as other muxers do, so blocks match BestSource's frame count and the plan. (Designer's call.)
- **Timestamps from the PTS.** Each block's timestamp is its PTS minus the episode's first frame's PTS, in milliseconds, so the first frame is at 0 and subtitles, chapters and audio line up as in an encode. Blocks are written in decode order, so a block's timestamp can be less than the one before it (B pictures), which Matroska allows.
- **Across clips.** A segment boundary (a new clip, its own PTS base) continues the timeline from where the previous segment's planned duration ends, as the planner already counts it.
- **Codec private data.** H.264: an `avcC` record (`V_MPEG4/ISO/AVC`) built from the stream's SPS and PPS, with the NAL units written length-prefixed rather than with start codes. HEVC: an `hvcC` record (`V_MPEGH/ISO/HEVC`) from VPS, SPS and PPS. The video track also carries pixel size, display size from the SPS's aspect ratio, default duration from the frame rate, and colour elements from the VUI (HDR mastering metadata for HEVC when present).
- **Dolby Vision.** A UHD disc's enhancement layer (EL, with the RPU metadata) is a second HEVC stream: on PID 0x1015 in the same clip, or in a clip of its own named by a playlist sub-path (some discs do this; tools that read only the main clip miss it). The remux keeps it in the one video track, as MakeMKV and `dovi_tool` lay out dual-layer Dolby Vision in Matroska: each base-layer access unit is followed by its EL picture's NAL units, each wrapped whole in a NAL unit of type 63, then its RPU as a NAL unit of type 62; the EL's access unit delimiters are dropped, as the base layer's are. The track carries the Dolby Vision configuration record (`dvcC`, profile 7, compatibility id 6) in a `BlockAdditionMapping`. A player without Dolby Vision plays the base layer as HDR10. EL units pair with base-layer units by PTS; a missing or extra EL unit refuses the episode naming the time. A single-layer disc (profile 8, the RPU inside the base layer) needs nothing beyond the `dvcC` record, whose compatibility id comes from the base layer's transfer: 1 for PQ, 2 for BT.709, 4 for HLG. An episode whose play items have an EL on some and not others is refused from the playlist and its CLPIs, before any clip is read; so is one whose playlist has a type 10 sub-path, or whose clips list PID 0x1015, while one of its play items gets no EL it can place (a sub play item that doesn't cover the item or syncs to another, a 0x1015 stream that isn't HEVC), naming the play item and the playlist, since writing it would lose the Dolby Vision without a word. (Designer's call on the layout: a second video track is what no player reads. DGDemux's `-mergedv` makes the same merged stream through `dovi_tool`; its `-mergedv81` instead converts to single-layer profile 8.1, which more players read but which drops the EL. That conversion is a possible later option, not this stage.)
- **Refused codecs.** MPEG-2 and VC-1 video stop the episode before anything is written with "Remux doesn't support MPEG-2 video yet" (or VC-1), exit code 2.

### 5.3 Audio

- **LPCM to FLAC.** The existing audio script decodes the stream (BestSource, already sample-exact to the video), the WAV guard checks it, and `flac` encodes from stdin (`flac --best --ignore-chunk-sizes -` or the equivalent; the builder picks the arguments). The FLAC must keep the source's bit depth: a 24-bit stream must come out of vspipe and into FLAC as 24-bit, not padded to 32, and a 16-bit stream stays 16. The builder checks what vspipe's WAV writer gives for BestSource's 24-bit output, and fixes the bit depth in the script if needed. The track's CodecPrivate is `fLaC` and the STREAMINFO block; packets are FLAC frames, stamped from their sample position. flac writing to a pipe leaves STREAMINFO's total samples and MD5 at 0, so the remux counts and hashes the WAV on its way into flac and writes both into the CodecPrivate once the frames are written (the writer overwrites it in place: the block's length does not change).
- **Everything else copied.** Demuxed from the clip and written frame by frame, timestamped from its PTS against the episode's first video frame, as the video is. A copied frame can't be cut, so where an episode starts and ends depends on the codec:
  - AC-3, E-AC-3, DTS and DTS-HD (MA and HR, core and extension together as one frame): every frame is a decoder start point, so an episode takes the frames whose start falls inside its planned sample range. The track is at most one frame off at each end (about 11 ms for DTS, 32 ms for AC-3), and its first block's timestamp says where it really starts.
  - TrueHD: a TrueHD frame is 1/1200 s (40 samples at 48 kHz), and a decoder can start only at a major sync. An episode starts at the first major sync at or after its planned start and ends at the last frame before the next episode's start. Inside an episode, a clip after a plain join restarts the same way. At a seamless join (connection condition 5 or 6) the two clips may still be independently encoded streams: when the next clip has a major sync of its own in the overlap window (from where the earlier clip's audio ends, or a little earlier, up to the clip's first video frame), its units run from that major sync and the earlier clip's units it overlaps are dropped, so the stream restarts cleanly; with none there the clips are one stream cut in two, and it runs on through the unit that straddles the clip's start. On a Blu-ray the TrueHD PID also carries an AC-3 frame stream for older players; it is dropped, since the TrueHD is the same audio (designer's call; the owner can still have it written as its own track if wanted).
  - Across clips in one episode, a TrueHD stream can repeat a frame at the boundary, which drifts the audio by about 1 ms per boundary when joined naively. The remux removes the duplicate minor frame at the end of the earlier clip, never a frame holding a major sync, as the mlp TrueHD tool documents and MakeMKV does. The builder checks the same for DTS-HD at boundaries. More generally, at a clip boundary inside an episode, copied audio is placed by its PTS on the episode's timeline: audio of the earlier clip that runs past the boundary is dropped frame by frame, and a gap is left as a gap (the next block's timestamp says where it resumes), so no audio drifts from the video. DGDemux calls this gap processing and does it for every stream.
- **The `{audio}` token** writes the codec names most release names in the owner's library use (counted on the NAS 2026-12-08), each joined to its channels (the owner's choice): `FLAC2.0`, `TrueHD5.1`, `TrueHD7.1.Atmos`, `DTS-HD.MA5.1`, `DTS-HD.HRA5.1`, `DTS-X7.1`, `DTS5.1`, `DD5.1`, `DDP5.1`, and `DDP5.1.Atmos` once E-AC-3's Atmos signal is read (it is not, see below). Every tag joins the channels to the codec (the owner's choice); Atmos comes after the channels, for TrueHD and DDP alike. TrueHD's Atmos is recognised from the stream itself (the substream carrying objects). DTS:X has no published mark, so it is recognised by measurement: a word measured on a disc's DTS:X track (0x02000850) inside the XLL extension of each of the stream's first three frames. E-AC-3's Atmos signal (joint object coding, ETSI TS 103 420) is not read, so an E-AC-3 stream with Atmos is named `DDP5.1`.
- **Tools.** `flac` joins the required tools for a remux (`brew install flac`). It is checked only when a remux is asked for; SvtAv1EncApp and opusenc are not needed for a remux.

### 5.4 Matroska writer

`@seikou/matroska`'s writer is AV1 and Opus only. It grows:

- video tracks with a codec id and codec private data of the caller's choosing (AV1 stays as it is), blocks in decode order with their own timestamps and key-frame flags;
- audio tracks with any codec id, optional codec private data, bit depth, and no Opus-only elements (CodecDelay, SeekPreRoll) unless given;
- clusters that open at video key frames, as now.

The package stays host-neutral (no `node:`), and its public API, examples and `public-api.txt` follow (`npm run devsite:model`).

## 6. How the owner uses it

### 6.1 Command line

```sh
npm run seikou-encode -- encode <disc> --playlist 00000 --episodes "1-6,7-12" --remux --out out \
  --name "Lantern.Road.S02E{e}.{res}.BluRay.Remux.{audio}.{video}-grp"
```

`--remux` makes remuxes instead of encodes; `--crf`, `--preset`, `--film-grain`, `--svt-args` and `--opus-bitrate` are refused beside it (exit 2), as are `--nas` and `--web`.

### 6.2 Names and the release folder

A release is named from two parts the owner gives and tokens the encoder fills:

- **Release base**: the show and season as the owner writes them, typed per job: `Lantern.Road.S02`.
- **Release tail**: from the profile, with tokens: `{res}.BluRay.Remux.{audio}.{video}-grp`.

From them:

```
<out>/Lantern.Road.S02.1080p.BluRay.Remux.FLAC2.0.H.264-grp/          <base>.<tail>
  Lantern.Road.S02E01.1080p.BluRay.Remux.FLAC2.0.H.264-grp.mkv          <base>E{e}.<tail>
  Extras/
    Lantern.Road.S02.NCOP1.1080p.BluRay.Remux.FLAC2.0.H.264-grp.mkv     <base>.<label>.<tail>
```

Tokens (filled per file, so an extra with PCM audio says so in its own name):

- `{e}`: the episode's number from its title on the Episodes page, padded to two (refused, exit 2, when an episode has none).
- `{res}`: `1080p`, `720p`, `2160p`, `480p` or `576p` from the video's height (`1080i` for interlaced).
- `{video}`: `H.264` or `HEVC`, read from the stream: `DV.` before a Dolby Vision stream, then `HDR10.` for a PQ picture or `HLG.` for an HLG one (`DV.HDR10.HEVC`, `HDR10.HEVC`, `HLG.HEVC`; Dolby Vision on a BT.709 base is `DV.HEVC`, on HLG `DV.HLG.HEVC`), as release names write it.
- `{audio}`: the first audio track, as in §5.3.

The folder takes its tokens from the job's first episode that is not an extra (else its first episode). A job whose folder already exists in `<out>` adds to it (an extras job after the episodes, or the next disc of the season). A file of the same name is replaced only after the new one is complete, as now.

**Extras.** On the Episodes page, an episode group can be marked as an extra with a label (NCOP1, NCED2, PV, Menu, or any other short word without dots or slashes). A marked group is named `<base>.<label>.<tail>` and goes in `Extras/`; it needs no episode number. Creditless openings and endings usually sit on their own playlists, so an extras job is typically its own playlist with one group per extra.

Encodes keep today's `--name` pattern (`{n}`); the release layout is for remuxes only in this stage.

### 6.3 The command line

```sh
npm run seikou-encode -- encode <disc> --playlist 00000 --episodes "1-6,7-12" --remux --out out \
  --release Lantern.Road.S02 --tail "{res}.BluRay.Remux.{audio}.{video}-grp"
```

`--remux` makes remuxes instead of encodes and needs `--release`; `--tail` defaults to `{res}.BluRay.Remux.{audio}.{video}` (no group). Extras come from the Episodes page's labels, which the command reads with the chapter names; `--extras 2=NCOP1,3=NCED1` names them for this run instead, by episode number in `--episodes` (a label the Episodes page's rule refuses, such as `NC.OP`, is exit 2), and wins over the page's label for the same episode. `--crf`, `--preset`, `--film-grain`, `--svt-args`, `--opus-bitrate` and `--name` are refused beside `--remux` (exit 2), as are `--nas` and `--web`.

### 6.4 The app

- A profile gets an output kind: Encode (today's settings) or Remux. A Remux profile holds the release tail instead of the SVT-AV1, Opus and web settings, and its destination is a folder only.
- The queue dialog for a Remux profile asks for the release base (remembered per show, so a season's next disc offers it), shows the folder and file names it will write, and says when the folder already exists and will be added to.
- The Episodes page gets the extra marking (§6.2).
- A job's line in the queue says Remux; remux jobs share the queue with encodes, one at a time. `jobCli` prints a remux job as its `--remux` command.

## 7. Constraints

- The encoder's licence and dependency rules: no ffmpeg, no MKVToolNix, child processes for external tools, new files `LGPL-3.0-or-later`.
- `@seikou/matroska` stays free of `node:` and `Buffer` (`no-node.test.ts`).
- Public repo: fixtures and tests use made-up names; the owner's titles and group tag appear only in their own settings.
- Seikou's server, player and NAS wire do not change.

## 8. Deferred: two discs

The follow-up adds audio and PGS streams from a second disc of the same episodes (another region's release), lined up against the first disc's video. It needs: choosing the second disc's playlist and matching its episodes, measuring its offset per episode (the helper's audio line-up already matches a subtitle track against audio and could match audio against audio), cutting its streams on that offset, and the record and Details listing tracks from both discs. The writer generalised here is what it writes with. Its own spec.

### 8.1 Later: remuxes uploaded to the NAS

Built (2026-12-09): see `2026-12-09-remux-nas-upload-design.md`. What follows is the original outline.

After the app stage, a remux can go to the NAS as an encode does: a writable bind of the owner's remux folder into the container (`REMUX_MOUNT`, alongside `ENCODES_MOUNT` and its compose file; the library roots stay read-only), an owner-only resumable upload route that files each upload under its release folder and `Extras/`, and the encoder uploading each finished remux and deleting it locally, so this machine holds about one episode at a time. The NAS lists nothing from it: the player does not play remuxes. Its own spec.

## 9. Left to the builder

- `flac`'s arguments, and how bit depth survives vspipe (§5.3).
- HEVC access-unit splitting, and where the `avcC`/`hvcC` builders live (`@seikou/bdmv`'s `codecs/` is the natural home, beside the parameter-set readers).
- How the remux sources are shaped so `encodePlan` takes either an encode's chains or a remux's sources without a second copy of its muxing code.
- Test fixtures: `fixtures/synthetic` discs already carry H.264 with LPCM and AC-3; HEVC, TrueHD, DTS-HD and a dual-layer Dolby Vision clip (made-up content; `dovi_tool` can generate an RPU) need adding to the builders. Dolby Vision, Atmos and DTS:X also need a check against a real disc of the owner's, through `fixtures/local/`.
- Where the extra labels are stored (beside chapter names in `episode-info.ts` is the natural place) and where the release base is remembered.

## 10. References

- mlp, a TrueHD demuxer, on joining TrueHD across Blu-ray segments: https://github.com/domyd/mlp
- dovi_tool, for the Dolby Vision layer and RPU layout: https://github.com/quietvoid/dovi_tool
- DGDemux 1.0.0.78's manual (the owner's copy on the NAS). It demuxes a whole playlist into elementary streams kept in sync with the video, seamless branching included (audio "gap processing", `-nogaps` to turn it off); honours play items' in and out times only with `-strictpl` (the planner always does); writes TrueHD, its embedded AC-3 and the two together as separate files (`-thd 0`, `1` or `2`; this design writes the TrueHD alone, like `-thd 2`); and merges a Dolby Vision enhancement layer into the base layer as MakeMKV does, through `dovi_tool` (`-mergedv`; `-mergedv81` converts to profile 8.1, `-dvstrip` strips HDR10+). It does not cut at chapters; `-ep` splits a playlist per M2TS.
