# Known issues and open items

Items left open on purpose. Each one says why it was left and
what would change that decision.

For Blu-ray behaviour, doing as libbluray does settles nothing: the target is a licensed player.
[real-player-audit.md](real-player-audit.md) (2026-12-03) says what a real player does and gives the sources. Entries
below that differ from a player name the audit's entry (C1, D2 and so on), say what Seikō does today, and point to
the [roadmap, "Next up"](roadmap.md#next-up-behave-like-a-real-player), which plans the change. None of those changes is built yet.

## Performance

- **Rejected: demux PID peek.** Skipping unwanted PIDs before parsing measured
  103 ms vs 105 ms per 400 MB, which is no gain, so it was not kept.

## Encodes library

- **A show's id can change once its AniList chain has loaded.** An encodes show is named by its series' root AniList
  entry. While a prequel isn't loaded yet (entries come from AniList in the background, one at a time), the show is
  rooted at the earliest entry known, and its id changes when the real root arrives, as a disc title's does (ruling
  T7h). The list is read again on a 404, so a stale link recovers. *Revisit if* ids need to outlive the chain loading
  (a stored alias from the old id to the new one).
- **Discs and encodes share one person's 500 places.** `PlaybackStore` keeps at most 500 places a person, counting disc
  places (`d.`, `f.`) and encode places (`e.`) together, and evicts the oldest first, finished ones before unfinished.
  Watching a long series as encodes can so push out finished disc places (and then unfinished ones), which drops their
  Watched marks and Up next. *Revisit if* someone hits it: a cap per library, or a larger one.
- **An encode's Anime Tosho search lines a pick up on its source playlist, which may hold several episodes.** The NAS
  aligns the track against the whole playlist's audio, and the player moves it back by the episode's start
  (`encodePickStartUs`); a pick the NAS couldn't line up (no source disc on the NAS, or low confidence) keeps its own
  timing, from the episode's start. The release's file is chosen by the encode's episode number, else the viewer picks
  it. An encode without the source tags offers no search.
- **The encodes E2E doesn't play in WebKit on Linux.** CI's Linux WebKit reports an AV1 decoder, reads the episode
  and then buffers at 0:00 without showing a frame, so `tests/e2e/encodes.spec.ts` skips its playback tests there
  (`LINUX_WEBKIT_ENCODES`); they run in WebKit on macOS. Safari plays encodes; the cause in Linux WebKit's AV1 or
  Opus decoding was not found. *Revisit if* encodes are checked on a real iPhone or iPad, or Linux WebKit changes.

## Tracks from another release

- **Nothing is played from the other release yet.** The NAS pairs the episodes two Blu-ray editions of a season both hold and lines them up; the player doesn't ask for the answer, so no dub or subtitle of the other release is offered. Audio, then PGS, then remembering the pick are the later stages of `2026-12-19-other-release-tracks-design.md`.
- **Only the night's pass lines anything up for now.** A pair is lined up at once when a device asks for it (`GET discs/<id>/other-release`), and no page calls that route until the tracks are offered.
- **The matcher's thresholds are unchecked on a real season on the NAS.** They are the encoder's, which lined up the owner's remuxes from VapourSynth's frames; the NAS reads frames through ffmpeg. Compare a few lined-up offsets with the encoder's kept line-ups for the same pairs before the tracks are offered.
- **How long a season takes on the NAS is unmeasured.** `scripts/lineup-speed.ts` times one side with software and with QSV decoding; `LINEUP_DECODE` stays `software` until that is run there.
- **Blu-ray editions only.** An edition holding a DVD, an HD DVD or a Video CD pairs with nothing.
- **A pair whose lengths are more than five minutes apart shows as waiting until its turn**, then as one that can't be lined up: a whole playlist's length is read with the disc, not from the catalogue.

## Encoder and the NAS

- **A helper session's NAS disc is remembered for the app's run.** A session on a NAS disc keeps the mirror it opened
  (`<data>/fetch/<disc key>/`) until the app stops, so a disc changed on the NAS meanwhile (replaced, re-ripped) shows
  only as failed stream reads in that session's player and line-up. *Revisit if* NAS discs change while people work on
  them: check the NAS's manifest when a session is reopened.
- **Staged files of a failed command-line remux to the NAS are never cleaned up automatically.** `encode … --remux --nas`
  writes each episode to `remux-staging/<run>/` in the data directory and, when an upload fails, keeps the file and names
  it; a rerun starts a fresh remux and upload, so the kept file (and the folders of old runs) stay until someone deletes
  them. The app's jobs delete theirs on Cancel. *Revisit if* staging folders pile up: prune those of runs older
  than a few days at start.
- **The remux folder's guard can't protect the first upload, or a reset data volume.** The NAS notices a remux folder
  emptied by an unmounted drive through the `.seikou-remux` file it wrote on first use and `remux-folder.json` in its
  data. Before the first upload has completed nothing is there to check, and after the data volume is reset while the
  drive is away the server has no record to compare the empty mount with and takes it for the folder. *Revisit
  if* either happens: make the owner confirm the folder once in the owner screens.
- **Test encodes of NAS discs are refused** (409 `nas-test-unsupported`). A test reads stretches spread over the first
  episode, which would mean fetching its clips whole for samples that are thrown away. *Revisit if* testing profiles on
  NAS discs is wanted: fetch the episode's clips for the test as a job does.
- **The command line's NAS encode can't run beside the app or `serve` on the same data folder.** `encode nas:<key>`
  holds the data folder's queue lock (`jobs.lock`) for its run, because clip claims live in one process: an app or
  `serve` beside it would empty the clips the encode fetched, or rewrite the mirror under it. It refuses with exit code 1
  while another process holds the lock. *Revisit if* both are needed at once: keep the holders on disk, or queue the command line's encode through the
  running app.
- **An upload needs about 1.1 Mbit/s upstream.** Each 8 MiB upload chunk has a 60 s timeout, so a slower link times out
  on every chunk: the job encodes its other episodes, then waits for the NAS until it is cancelled. *Revisit if* someone uploads over a slow link: size the chunks
  to the measured rate, or lengthen the timeout with the chunk's progress.
- **A film's bonus disc, filed as a disc slot, must be checked before the film can be queued.** The NAS lists no
  episodes for a film or an unnumbered group, so the encoder can't tell which of its discs hold something to encode:
  every disc of such a season blocks Queue until it is checked, a bonus disc included, and its checked groups are the
  episode count. *Revisit if* it is a nuisance: let the owner mark a disc as not to encode.
- **An own title has no NAS episode list, so its counts come from checked discs only.** The NAS knows how many
  episodes AniList and TMDB give a season, not what the owner typed in by hand. A show made of own titles shows "Not
  checked yet" or "N so far encoded" until its discs are checked, and its season's Queue waits for every disc.
  *Revisit if* own titles should carry an episode count: let the owner enter it on the NAS.
- **A disc whose episodes each sit on their own playlist is checked once per playlist.** When the NAS lists a disc's
  episodes on per-episode playlists and no playlist holds them all, each of those playlists is grouped and marked
  checked on its own, and the season's Queue makes one encode per playlist. A playlist that holds them all (a play-all
  playlist) is checked once instead: the episodes the NAS lists elsewhere map onto its groups by title and number.
  *Revisit if* such discs are common: check a disc's per-episode playlists together on one page.
- **A queued job is "Queued" only through the disc's current checked grouping.** The season page reads a queued NAS
  job as the episodes of the checked grouping with the job's playlist and episode list (the same list however it is
  written). A job queued for another
  episode list, or for a disc whose check changed since, shows its episodes as To encode again, and the season's Queue
  would offer them a second time (the NAS keeps one file for each pair, so a second upload replaces the first).
  *Revisit if* it happens in practice: key a job's episodes by title and number when it is queued.
- **A show's details can be up to 10 minutes old.** The NAS's list of shows and which episodes are encoded are asked
  every time, but a show's detail (its seasons, discs and episode lists) is kept for 10 minutes (`<data>/nas-titles.json`
  also holds the last answers for when the NAS can't be reached). A disc the owner refiled in Seikō's own admin
  screens, or a title the NAS matched meanwhile, shows in a show's page only after Rescan, which reads every show's
  detail again (`?refresh=1`); a check made here refreshes the titles it changed. *Revisit if* the delay confuses: ask
  the NAS for a catalogue version.
- **A remux counts a core-only DTS stream's channels from its core header and the XCh extension only.** The layout in
  `{audio}` and the track's Channels is read from each stream's own headers (LPCM's channel assignment, AC-3 and
  E-AC-3's `acmod`, `lfeon` and `chanmap`, DTS's `AMODE`, `LFF` and XCh), but a DTS core carrying an XXCH extension
  (more than 6.1 channels without DTS-HD) is counted as its core; the frames are copied whole and decode as they are.
  A DTS-HD stream (Master Audio, High Resolution, DTS:X) is not affected: its layout is read from the extension
  substream's asset descriptor (the total channel count and the speaker activity mask). *Revisit if* a core-only
  stream with XXCH turns up: read the XXCH header's channel mask.
- **A remux's TrueHD leaves a short gap at a non-seamless clip join.** A TrueHD decoder can start only at a major
  sync, so after a join that is not seamless the next clip's TrueHD starts at its first major sync, and the units
  before it are left out: a gap of up to one major-sync interval, about 13 ms typically and at most about 107 ms. The
  other tracks, and the TrueHD after the gap, stay on the video's timeline. A seamless join leaves no gap: the next
  clip restarts at its own major sync just before its start when it has one there, the earlier clip's units it
  overlaps dropped, and otherwise runs on from the unit that straddles the start.
  *Revisit if* the gap is heard on a real disc.
- **A remux refuses a Dolby Vision playlist with a play item that has no enhancement layer.** When a playlist has a
  type 10 sub-path, or one of its clips lists PID 0x1015, every play item the episode plays must have a layer the
  remux can place (a sub play item covering the item, or a main-clip 0x1015 coded as HEVC); otherwise the episode is
  refused, naming the item, rather than written as HDR10 without its Dolby Vision. *Revisit if* a disc has a
  deliberate item without Dolby Vision (a logo or a short insert) in such a playlist: let that item through as plain
  HDR10.
- **A remux names a DTS-HD Master Audio stream by its first frame.** A stream on coding type 0x86 is named
  `DTS-HD.MA` when its first frame's extension substream carries an XLL (lossless) extension, and `DTS-HD.HRA` when
  it does not, so a Master Audio stream whose first frame has no XLL is named HRA; the frames are copied whole either
  way. *Revisit if* such a stream turns up: look for XLL over the first few frames, as DTS:X is looked for.
- **A remux names DTS Headphone:X tracks `DTS-HD.MA2.0`.** A Headphone:X track is a stereo Master Audio stream that
  carries no mark of its own in the stream, so nothing tells it from any other stereo Master Audio track. *Revisit if*
  a mark turns up on a disc: name it from there.
- **A remux names an E-AC-3 stream with Atmos `DDP5.1`, not `DDP5.1.Atmos`.** Atmos in Dolby Digital Plus is signalled
  by joint object coding metadata, which ETSI TS 103 420 defines and ETSI TS 102 366's own E-AC-3 syntax does not; the
  remux reads only the latter. The frames are copied whole, so the Atmos is kept; only the name leaves it out.
  *Revisit if* the owner's discs carry E-AC-3 Atmos as the first audio track: read the JOC flag from TS 103 420.

## Video

- **3D Blu-ray, first stage (2026-12-04)** (spec `docs/superpowers/specs/2026-12-04-bluray-3d-design.md`). A 3D
  playlist (one whose extension data names a dependent view) plays with both views decoded by edge264 in WebAssembly
  (`mvc.wasm`, one thread), paired by decode time and shown side by side, top and bottom or as a red and cyan
  anaglyph; with 3D off, or where the device is too slow or the second view can't be read, it plays in 2D. Left
  open, on purpose: a disc's subtitles (PG) sit at the depth the disc gives them in the two split modes (its offset
  sequences, read from the dependent view's stream and `STN_table_SS` as measured on one disc; which way the
  direction bit points is taken from the usual reading, in front of the screen when clear, and was not checked on a
  3D display; a group's offsets are counted from its first unit's time, a picture or two late where a group opens
  with B pictures), while menus, text subtitles and the anaglyph picture stay at screen depth; the disc's 3D menus and 3D subtitle streams (`STN_table_SS`'s other entries) are not read; interlaced 3D is
  refused by the decoder; a multi-angle item inside a 3D playlist plays in 2D; a quality level is 2D (it re-encodes
  the base view); shaders, deinterlacing, the HDR conversion, the element path and Picture in Picture don't take a
  pair; BD-J's stereoscopic classes stay stubs; PSR24 is set as libbluray sets it (all ones), since its bits are not
  public; the speed gate decodes a plain H.264 clip and assumes a pair costs 1.34 times a picture (measured on one
  disc); each picture takes the earliest unit time not yet given out, so a picture the decoder drops shifts the
  times after it until the next seek. Checked on the synthetic disc and, outside the repo, on one real disc's
  playlists and a 17-second sample; not watched on a 3D display, and not on a phone. Over a NAS the two clips are
  read side by side: the read-ahead follows the last two files read and keeps what lies ahead of either. Measured on
  the owner's NAS (2026-12-04, BD3D_DISC_A, two minutes read at four times real time): 662 MB, the film plus its
  read-ahead, where the single-cursor reader fetched 2,084 MB; the same film in 2D, 530 MB where it fetched 664 MB. After the second view fails, a seek still reads it, and its units are dropped. The split modes apply to
  a 3D disc on the canvas only (a 2D disc, and video in the page's element, are drawn whole). *Revisit if* a 3D film shows
  the eyes swapped, subtitles that are uncomfortable in depth, or stutter on a device the gate let through.
- **Interlaced H.264 (1080i) is decoded in software.** Chrome's hardware decoders fail on streams with
  `frame_mbs_only_flag` 0 ("Decoding error"; HDMV_DISC_A's 1080i logo is MBAFF), so those streams are configured with
  `prefer-software`. The decoded fields are then deinterlaced (see Deinterlacing below). *Revisit if* software decoding
  can't keep up with a disc's 1080i on a device.
- **H.264 that redefines a PPS id switches to software decoding, losing a few pictures at most.** Some encoders resend
  PPS 0 with other content on nearly every picture. Chrome's hardware decoder on macOS fails on such a stream every
  few seconds ("Decoding error", then frames lost to the next keyframe); ffmpeg and Chrome's software decoder decode
  it cleanly. The first PPS only shows up after `configure()`, so the decoder reopens with `prefer-software` when it
  sees the redefinition. It keeps the units fed since the last key unit (at most 120) and replays them into the
  software decoder: pictures already handed out are decoded for reference only, the rest as they were fed. On
  HDMV_DISC_A's clip that redefines PPS 0, the first 12 s presented 281 to 286 of about 289 pictures (248 when the
  switch resumed at the next key unit; 279 of 278 on a clip of the same disc without a redefinition). The few still
  lost are, it seems, pictures the hardware decoder held when it closed, whose software decode comes too late to show.
  *Revisit if* that shows: hold the first units until the PPS pattern is known.
- **MPEG-2 and VC-1 video is decoded in WASM, on the CPU.** The browsers decode neither, so FFmpeg's decoders run
  in `video.wasm` in a worker of their own, single-threaded. Measured on the synthetic discs in Chrome, Firefox and
  WebKit on an Apple silicon Mac: 1.2 to 1.6 ms a 1080 picture for MPEG-2 and 3.1 to 4.0 ms for VC-1. Phones are
  not measured by the tests; a hand speed test on an iPhone 17 Pro found the decoder fast enough. A device that
  falls behind skips B pictures; on a NAS disc the player switches to a re-encoded level after 10 s of playback
  skipping without a break, or at once when the decoder fails. A stream the decoder takes and makes no picture of
  (units it rejects, or VC-1 whose sequence header never comes) counts as failed after 5 s of waiting to play with
  over a second of video decoded: it plays without a picture, with the notice. *Revisit if* a browser gains MPEG-2 or
  VC-1 decoding.
- **Without the WASM decoder, MPEG-2 and VC-1 play without a picture (5e).** Where the decoder can't start (a browser
  that can't start a worker from a worker, `?novideowasm=1` in tests, or a device offline before `video.wasm` was
  ever fetched: the service worker keeps it in a runtime cache, not the precache, so it needs one online play first),
  a playlist with such video, HDMV or BD-J, plays as libbluray plays it, with audio, subtitles and IG or BD-J menus
  over black, its reads paced by the clock, and a notice once per disc ("This disc's video can't be played here yet,
  so it will play without a picture"), cleared when a playlist with a picture starts and not shown again for that
  disc. A playlist with such video and nothing else playable still runs, silent and black on the wall clock, to its
  end: libbluray does the same, and some HDMV programs rely on it. `UnsupportedCodecError` is left for a
  decoder that fails to configure. *Revisit if* a precached decoder is worth its 1 MB to every visitor.
- **The decode speed probe runs ahead of the first pre-flight, but can still be waited for.** A paired device with no
  disc open measures 5 s after the landing screen shows, when the browser is idle and the page visible
  (`src/ui/early-speed-probe.ts`); the answer is kept 30 days. The engine discards a measurement that a disc's loading
  or playing or the page hiding overlapped, since its numbers would be too low. A pre-flight opened before the early
  probe finished shares it, and one opened with no answer yet still measures, raced against its own 10 s bound, and
  the levels request, which needs its answer, starts only then, so that first open can still wait up to about 20 s.
  A probe asked while the page is hidden or another disc plays answers unknown, and that open gets no Original.
  *Revisit if* the wait is still noticed: ask the levels with a provisional answer while the probe runs.
- **No progressive VC-1 is tested, nor VC-1 pulldown.** ffmpeg can't encode VC-1, so the one VC-1 fixture
  (`disc-vc1`) is a CC BY 1080i sample; progressive VC-1 and VC-1 with pulldown flags are untested until a disc or a
  licensed sample has them.
- **1080i VC-1 on an iPhone 17 Pro plays at frame rate, not field rate, and the decoder is not why.** The deinterlacer's
  frame pacing steps down within the first half minute of video and shows one picture a frame, a steady 29.97 a
  second. Measured 2026-11-18 over a 10-minute play of a 1080i VC-1 film with five seeks: 132 pictures dropped in all,
  nearly all around the seeks, A/V offset within 10 ms on average and 16 ms at most outside one brief 50 ms window, no
  decoder errors. The same device plays 480i MPEG-2 with 0 dropped. A profile of the same film on 2026-11-19 put the
  cause in WebKit's GPU process, not the WASM decoder:
  - **Decoding** takes about 10 ms a picture, 15 to 17 ms in heavy scenes, in its own worker, inside the 33 ms a frame allows.
  - **The engine worker's own work** is about 3 ms a display tick in all: the tick itself, demuxing, plane uploads, the metric readback and the decoder's messages.
  - **The worker blocks after each tick** while its canvas is committed. That's about 4 ms for film and 4 to 6 ms at field rate in one stretch of video, but 11 to 14 ms through another stretch from its first second (a cool phone on a clean link, 2026-11-19; up to 24 ms when warm). At that cost only about 50 ticks fit in a second, so pictures drop and the step comes. It is not a spike at the switch into video.
  - **`transferToImageBitmap`**, which hands the deinterlaced picture to the compositor, stalls up to 17 to 22 ms in the costly stretch, against 3 ms elsewhere.
  - **The GPU work itself is small:** waiting for the GPU after the upload, the bwdif pass and the colour conversion each takes under 0.3 ms.
  - **The fall-back shader** changes nothing.
  - **Leaving out the 2D compositor's draw of the picture** halves the cost of a cheap stretch, but not of a costly one.
  - **Runs on a warm phone cost more,** even at frame rate.

  - **Drawing straight into a visible canvas doesn't fix it either.** A throwaway build (2026-11-19) had the deinterlacer draw into a WebGL canvas under the 2D one, with no ImageBitmap and no 2D draw, and the 2D canvas redrawn only when an overlay changed. It still dropped pictures from the same point in the film, stepped down to frame rate at 44 s, and dropped 41 in 100 s (45 to 52 before).

  - **The page's main thread is not it either.** A probe injected without Web Inspector found it idle through the costly stretch: 60 frames a second and 4 ms timer lag. A Web Inspector Timelines recording showed the page's own JavaScript small on every thread; the main thread's high CPU there was the inspector's own (its screenshots).
  - **Heat matters.** A run straight after the inspector session, on a warm phone, dropped 197 pictures in 100 s, against about 45 on a cool one.

  So moving pictures between canvases is not the whole cost. What remains is WebKit presenting a 1080 canvas 60 times a second in that stretch, while the decoder keeps a core busy; the cause of the difference between stretches is inside WebKit's GPU and compositing side, which a page can't see. The frame-rate step stays the iPhone's answer: a steady 29.97 a second. *Revisit if* a WebKit release changes canvas presentation, or a profile from Safari's own Web Inspector timeline on the device shows where the GPU process spends the time.
- **A playlist that starts mid-clip skips the clip's middle, unlike libbluray.** Entering at the IN point through the
  EP map is how a real player reads a clip; libbluray's read from the first packet is its own shortcut (audit,
  [found right](real-player-audit.md#found-right-or-closer-to-a-player-than-libbluray)), so this difference stays.
  libbluray's `_fill_clip` reads the
  first play item from the clip's first packet (`start_pkt = 0`). Over the network that downloaded every byte before
  the IN point first: a chapter playlist starting 31 minutes into a 480i MPEG-2 clip took 65 s to start over Wi-Fi.
  When the keyframe at or before the IN time lies more than 8 MB into the clip (`MID_CLIP_HEAD_BYTES`), the pipeline
  now reads the clip's first 8 MB for its IG and PG PIDs only (an IG menu muxed at the clip start), then PG from the
  keyframe 5 s before the IN time, then everything from the keyframe, and never reads the bytes between (measured on a
  playlist starting 290 s into a 100 MB clip at 40 Mb/s: playing after 1.3 s instead of 20.3 s, 3.6 MB read instead of
  100 MB). Navigation positions (marks, PSR8, `title_pkt`) still count from packet 0 as libbluray's do, since they come
  from the CLPI, not from the bytes. *Revisit if* a disc carries an IG epoch or a subtitle muxed in the skipped middle
  that is still on screen at the IN time.
- **A playlist ends 100 ms after its last picture.** Even when its last play item lasts longer (a single-picture
  still at the end), the playlist ends 100 ms after that picture, so such a still can end early. A real player most
  likely holds the last picture to the item's OUT time (audit [E1](real-player-audit.md#e-playlists-clips-and-audio): a strong lead, with no public sentence that says so;
  to be confirmed on a player before it is built). *Planned:* [roadmap, "Next up"](roadmap.md#next-up-behave-like-a-real-player).
- **Resolved for streams in the main clip: picking a PG stream re-read the playlist (2026-12-03).** Audit
  [D1](real-player-audit.md#d-subtitles-pg-and-textst): the switch restarted the pipeline, which reset the video and audio decoders; a player feeds its
  subtitle decoder by PID beside the others. A Blu-ray's pipeline now hands over every PG stream in the play item's
  own clip (`PipelineSinks.pgStreams`; a seek's lead read covers them all), `PgStreamControl.pushStream` decodes the
  selected one and keeps every stream's segments back to the last display set a decoder can start at that is due
  (`nav/pg-backlog.ts`, 48 MiB at most), and a switch, or turning the display on, decodes the new stream from there:
  no read, no reset, and the subtitle on screen shows at once. This differs from the audit's proposed side read, which
  would have cost a read per switch. Left open: a switch to or from TextST or PG on a sub-path still re-reads, as does
  any switch in the libbluray comparisons (`navigation: 'libbluray'`) and on a DVD, HD DVD or Video CD; a seamless
  play item change inside what is decoded again is passed through without the check a live read makes (a subtitle
  whose epoch ended at the join can stay until the next display set); past the 48 MiB the earliest sets go, and a
  switch then waits for the stream's next subtitle. Extra PIDs are demuxed for every Blu-ray playlist: not timed on a
  phone. Checked by unit tests and the fixture discs, not on a real disc with many subtitle streams.
- **Resolved: no `BDMV/BACKUP` fallback (2026-12-03).** Audit [E2](real-player-audit.md#e-playlists-clips-and-audio): `index.bdmv`, `MovieObject.bdmv`, a playlist or a clip
  information file that is missing, can't be read or doesn't parse is now read from its copy in `BDMV/BACKUP`, with a
  warning naming it (`readWithBackup` in `disc/open-disc.ts`); a playlist that exists only in the backup folder is
  listed. The NAS's library evidence (`titles/evidence.ts`: playlists, languages, the main title's HDR format) and
  the encoder (`readWithBackup` in `encoder/src/disc/playlist.ts`) read the copy the same way, and only for a file
  that is missing or doesn't parse, so a scan reads nothing more for a whole disc. Left open: a manifest doesn't
  inline `BACKUP`, so the app's library screens (the pre-flight's main title and facts) see only the files
  themselves; a quality level skips a clip whose CLPI doesn't read and serves it as the disc has it, which matches
  what the player then reads from the backup; the fansub pass lists only `PLAYLIST`; a folder with no `index.bdmv`
  beside a backup of it isn't listed as a disc; BD-J's extra clip information load skips a clip whose file is
  missing even when the backup has it. Checked by unit tests; no disc here needs its backup. *Revisit if* a disc
  with a damaged file is filed wrongly on the NAS.
- **Resolved: video attributes per play item** (2026-12-11, spec `superpowers/specs/2026-12-11-video-per-play-item-design.md`).
  A playlist whose items differ in video coding type, format or frame rate opens again at the item where they change,
  with that item's decoder and deinterlacing (audit [E3](real-player-audit.md#e-playlists-clips-and-audio)). *Left:*
  the change is a short gap, not seamless; no disc here mixes video kinds in one playlist, so it rests on unit tests.
  *Revisit if* a disc shows the gap where a player has none.
- **Resolved in part: audio on a sub-path** (2026-12-11, audit [E5](real-player-audit.md#e-playlists-clips-and-audio), spec
  `superpowers/specs/2026-12-11-sub-path-audio-design.md`). A stream on a synchronous out-of-mux sub-path (type 5) is
  listed as playable and read from its own clip by a second reader, in step with the main one. *Left open:* a
  browsable slideshow's audio (type 2), which runs on its own clock and needs a second output path; and no disc here
  carries audio on a sub-path, so it rests on unit tests. *Revisit if* a disc lists such a track and it is silent.
- **A picture size change in interlaced video briefly blanks the screen.** When the frame size changes (a 1080i item
  after a 480i one, or a new sequence header), the deinterlacer restarts at the new size and the pictures of the old
  size not yet shown are dropped, a black flash of about 0.1 to 0.3 s. On Blu-ray a clip's video attributes are
  constant, so it happens only at item boundaries of mixed playlists. *Revisit if* a disc shows it.
- **On the element path in WebKit, the sync telemetry can't see the last part of the display delay.** WebKit's
  `requestVideoFrameCallback` gives an `expectedDisplayTime` from another time origin (about -1.4e9 ms), so the page
  takes the callback's time plus one display refresh, measured from animation frames, as the time the frame shows. A
  frame that shows later than one refresh after its callback (a compositor that holds frames longer) is measured early
  by the difference, and the element is kept that much behind the sound while `avOffsetMeanUs` reads in sync. Judge
  lip sync in Safari by eye as well as by telemetry. *Revisit if* WebKit's `expectedDisplayTime` comes onto the page's
  clock.
- **On the element path in WebKit, every start begins about 33 ms behind the sound.** WebKit's audio clock first moves
  in one step of about 17 ms, so the page sees it running that far in, and `play()` takes about another display refresh
  to show its first frame; the start's catch-up, capped at 25% fast, removes that in about 0.15 s. A telemetry window
  that holds mostly those frames averages 8 to 20 ms (measured over 15 runs of `element-path.spec.ts` in Playwright's
  WebKit on macOS, one over 20 ms), and 35 to 43 ms with three tests running at once. `disc-hdr`, which starts as it
  opens (First Play, 1080p HEVC), averaged 28 to 43 ms in its first window in 10 of 11 runs on 2026-11-16 (31 to 33
  ms alone), so its sync test usually fails in WebKit on macOS, as it did with `?videopath=element` before the
  automatic choice. *Revisit if*
  the owner rules on the element path's start (a start timed from the audio output's predicted first sound, or a
  faster start catch-up).
- **The element path's sync is unchecked in Firefox.** Its E2E tests skip Firefox: on the CI runner Firefox has no
  running audio output (the clock falls back to the wall clock), and `disc-hdr` there played HEVC Main10 through MSE
  about 56 ms off the sound. Firefox on a desktop with audio passed all seven tests locally. Under Auto, Firefox takes
  the element path only for an HDR stream its MSE plays, or an SDR one its WebCodecs can't configure. *Revisit if*
  Firefox lip sync on the element path is reported, or its CI runner gains an audio output.
- **On the element path a BD-J background still shows only until the video element shows a frame.** On the canvas
  path the still is drawn under the video; over the element it would cover the picture, so the canvas draws it from
  the start of each element session until the page reports the element's first frame (`videoFrameShown`), and not
  again in that session. Discs show such stills in menus without video, where no frame ever comes, so they look as on
  the canvas path; a disc that shows a still beside a playing video smaller than the screen loses the still's visible
  part once the video starts. *Revisit if* a disc needs that.
- **HDR on the canvas path is converted to SDR, by a fixed curve.** The canvas path (Video output Always the canvas,
  a shader set on, a browser whose video element can't play the stream, or the fallback after the element failed)
  has no HDR. PQ video is converted there by the player (`render/tone-map.ts`, spec
  `2026-12-03-hdr-to-sdr-design.md`, audit [E8](real-player-audit.md#e-playlists-clips-and-audio)): SDR white stands for 203 cd/m², highlights are eased up to the stream's content light
  level (1000 cd/m² when it gives none), BT.2020 goes to BT.709. Before 2026-12-03 the picture was the browser's own
  conversion (dim, 203 cd/m² at half of white) or, with a shader set on, raw PQ values (washed out). Open: there is
  no brightness setting like a player's; the frame reaches WebGL2 with 8 bits a channel, so gradients are dithered
  into a fine grain; HLG is still left to the browser; where WebGL2 is missing the browser's conversion is drawn; and
  the result has not been watched on a real disc. It is measured on macOS only (Chrome and Playwright's WebKit):
  WebKit on Linux hands WebGL2 another picture for an HDR frame, so the conversion is wrong there. *Revisit if* a disc looks too dark or too bright this way (add the
  adjustment), or a canvas gains an HDR mode.
- **A Dolby Vision disc plays its HDR10 base layer.** The engine reads the main video PID only; a UHD disc's Dolby
  Vision enhancement layer (its second video stream, which carries the Dolby Vision metadata) is never read, and the
  element is given the base layer as HDR10 (Auto takes it as HDR from the CLPI's dynamic range type). *Revisit if* a
  browser plays dual-layer Dolby Vision through MSE.
- **HDR10+ metadata isn't passed on.** The fragmented MP4 carries the stream's static HDR metadata only (`colr`,
  `mdcv`, `clli`), so a browser shows an HDR10+ disc as HDR10, tone mapped by its static metadata. *Revisit if* a
  browser reads HDR10+ dynamic metadata from MP4 (an `hdr10plus`-style box or the SEI messages) and acts on it.
- **HDR SEI metadata is read once per change of parameter sets.** The `mdcv` and `clli` boxes come from the prefix
  SEI of the first access unit after the SPS or PPS changes, so clips that share an SPS but differ in MaxCLL (or
  mastering display) keep the first clip's values for the rest of the session. *Revisit if* a disc's clips carry
  different light levels under one SPS and the difference shows.
- **Whether a playlist is HDR is judged from the clip it starts in.** The path is chosen from the start play item's
  clip info and the first SPS, so a playlist that starts in an SDR clip and goes on into HDR ones plays on the canvas,
  without HDR, to its end. UHD discs keep a playlist's clips in one format as far as seen. *Revisit if* a disc mixes
  them in one playlist.
- **Overlays over HDR video: the gain is an assumption, unchecked by eye.** Over an HDR stream on the element path, on
  a display that reports HDR, subtitles and menus go through a second canvas presented by WebGPU in extended range
  (`rgba16float`, `toneMapping: { mode: 'extended' }`), their linear light multiplied by 2.03 (spec
  `docs/superpowers/specs/2026-11-24-hdr-overlays-design.md`). 2.03 is BT.2408's graphics white (203 cd/m²) over an SDR
  white of 100 cd/m², which assumes the browser shows extended 1.0 at 100 cd/m² while it shows PQ absolutely, as Apple's
  EDR is understood to map HDR10. No web API gives the display's SDR white in cd/m², and on Windows Chrome follows the
  system's "SDR content brightness", so the right gain there is 203 over that setting. Copying a PQ `VideoFrame` into an
  extended texture doesn't reveal the browser's mapping (Safari 27.2 passes the code through; headless Chrome tone maps
  to SDR). `?hdrgain=<n>` (1 to 10) tunes it. *Revisit when* the owner has judged it by eye on the iPhone and on Windows
  with HDR on, or a web API gives the SDR white level. Since 2026-12-03 the PG and IG palettes over HDR video
  are read as a UHD disc codes them, BT.2020 with the PQ curve (audit [D6](real-player-audit.md#d-subtitles-pg-and-textst),
  `render/graphics-colour.ts`): on this route 203 cd/m² becomes the overlay's white, which the gain puts back at
  203 cd/m², so anything a disc draws brighter than that is held at 203 cd/m²; flattened to SDR they take the video's
  curve. Before, they were read as BT.709, which made white text a mid grey. No fixture or disc has been looked at
  with such palettes: the rule is the format's white paper's. Since 2026-12-27 a disc's Java graphics are read the
  same way (`pqPixelColours`, converted where the plane is copied): the owner's Ultra HD disc with a Java menu stores
  its menu pictures with white near code 148 of 255, which is 203 cd/m² in PQ, and showed them as a dull grey; converted,
  they have their colours. The white paper speaks only of palettes, and not every disc does this: of the 72
  discs with HDR clips in the owner's library check, 64 carry menu pictures coded that way and 8 only ordinary ones,
  and one of those 8, run here, draws its plane at full range (97% of its opaque pixels over code 200). A disc's
  Java says which it draws through its graphics configuration (`org.blurayx.uhd.ui`:
  `HGraphicsConfigurationTemplateUHD.DYNAMIC_RANGE` with `DynamicRangeProperty.SDR` or `BDMV_HDR`, and the BDJO's
  initial configuration, `UHD_1920_1080`), which libbluray's classes keep to themselves; 14 of the 72 name those
  classes, and the initial configuration alone does not tell the two kinds apart. Until that is passed on, the
  plane is judged by what is drawn (`PqLikelihood`): once more than a twentieth of the opaque pixels copied have a
  channel over code 200 (about 1800 cd/m² in PQ), the plane is ordinary and is never converted. *Revisit by*
  reading the configuration Java sets, or *if* a menu is converted that should not be (too bright, washed out) or
  left dull.
  The plane keeps its last reading between playlists and while nothing plays (a menu over no video, or the first
  menu before any picture, is read as sRGB until a PQ frame has been shown). *Revisit if* a disc with HDR video draws
  its Java menu in ordinary colours (it would come out too bright and too saturated), or a menu shown before any video
  is dull. Background stills are not converted.
- **The video element is placed by the player while the HDR overlay is up.** Fitted by the browser (`object-fit:
  contain`), a 16:9 picture's left and right edges fall between screen pixels in most windows, and Chrome on a Mac
  then flashed thin white strips beside HDR video under the HDR overlay canvas (seen by the owner on a 4K disc,
  2026-12-03, on stable too; it came and went, and a console switch that moved the video onto whole pixels turned it
  off each time). So while the overlay layer is up the engine gives the page the picture's rectangle on whole canvas
  pixels with the layer's (`hdrOverlayPlace`'s `picture`), and the controller puts the video there, stretched to it
  (at most half a pixel from the fitted shape). Not reproduced with `disc-hdr` in Playwright's Chrome or in screen
  captures, so no test sees the strips: the tests check the rectangles only. *Revisit if* the strips show again, or
  where the canvas's box isn't on whole screen pixels itself.
  They showed again on 2026-12-27 with the video and the canvas on one whole-pixel rectangle (the owner, a 4K disc's
  studio logo): hiding the canvas removed them, trimming the canvas with `clip-path` did not, and trimming the video
  by 1 px did, so the lines are in the video's own outermost columns and the controller now also sets
  `clip-path: inset(1px)` on the placed video. Why Chrome draws them is not known.
- **Safari 26 on a Mac gets no HDR overlay: its float canvas is opaque.** Safari 26.6 on macOS shows an
  `rgba16float` WebGPU canvas made in a worker as opaque, whatever `alphaMode` says, so the HDR overlay canvas hid
  the video: a black picture with subtitles and menus over it (seen by the owner on the built-in HDR screen,
  2026-12-03, on stable and beta; hiding the canvas brought the picture back). `createWebGpuHdrPresenter` now clears
  a small canvas of the same configuration to transparent, draws it on a 2D canvas and reads a pixel: Safari 26.6
  gives alpha 255 and is refused ("the canvas is not transparent"), Chrome 158 and the Safari 27.2 engine give 0.
  Refused, overlays stay on the visible canvas at SDR white. The refused canvas is still painted black by Safari
  (the owner's Mac, 2026-12-03: presenter `unavailable`, picture and menus hidden), so the page hides the HDR canvas
  element whenever the engine presents no overlay on it (`up` in `hdrOverlayPlace`). Not measured on an iPhone or iPad with Safari 26: if the
  check reads opaque there too the overlay is off there as well, whether or not the page showed it right. *Revisit
  if* overlays over HDR in Safari 26 matter enough to present the layer from the page's thread, where the same
  canvas with extended tone mapping looked transparent.
- **Where the HDR overlay route isn't taken.** It needs WebGPU in the engine worker with extended tone mapping kept
  (`getConfiguration().toneMapping.mode`). Measured to have it: Safari 27.2 on an iPhone 17 Pro, headless Chrome 158
  and Playwright's WebKit on a Mac; Playwright's Firefox on the Mac has no WebGPU adapter, so its overlays stay SDR.
  Other browsers and versions are unmeasured. A float16 2D canvas is no route: Safari ignores `colorType` (reads stay 8-bit),
  Chrome stores values above 1 but has no extended mode for a 2D canvas (`toneMapping` is ignored, and
  `configureHighDynamicRange` exists on neither canvas), and both reject the `rec2100-*` colour spaces (measured
  2026-11-16 and 2026-11-24). A lost GPU device puts the overlays back on the SDR canvas until one more presenter is
  made (at the next HDR element session or when the page shows again); a second loss keeps them SDR for the page's life.
  The presenter costs one copy and one draw of the overlay layer per repaint that changed something: under 0.1 ms on
  the engine thread in headless Chrome, 2.5 to 3 ms in Playwright's WebKit, unmeasured on an iPhone.

- **Multi-angle: a seamless change is made where reading is, and is a brief refill where that is too far ahead** (spec
  `docs/superpowers/specs/2026-12-03-multi-angle-design.md`). A change inside a multi-angle play item leaves the clip at
  the next angle change point after what was read (libbluray's `bd_seamless_angle_change`), so the new angle shows once
  the data read ahead has played: 2 to 4 s on the canvas path. When that point is more than 5 s ahead of the picture
  (`SEAMLESS_ANGLE_MAX_WAIT_US`), when the item is not marked seamless, or when its clip has no angle change point, the
  change is a re-read at the current time, as an audio switch is. The element path (HDR, and SDR that WebCodecs can't
  decode) holds 4 to 10 s, so there the change is nearly always the refill. *Revisit if* that pause bothers on a real
  disc: make the change at the point nearest the picture and replace what was read past it (decoded frames, queued
  audio, the element's buffered range).
- **Multi-angle: the angle register follows a patent's account of a player, and BD-J follows libbluray.** PSR3 is kept
  across playlist starts and single-angle items, set to 1 as a multi-angle item starts that lacks the angle, and a
  change to an angle the item on screen lacks is not taken (Panasonic's US 7,912,352 B2; the specification is not
  public, and no player was checked). A BD-J playlist start still sets PSR3 to 1, as libbluray's Java stack does.
  The item's different-audio flag is read and not used. Packet positions a program sees (BD-J's, and the packets marks are tracked by) stay those of the first angle's
  clips, where libbluray recomputes them (`nav_set_angle`); chapters are found by time and are right at every angle.
  The owner's one multi-angle disc is a BD-J disc and was not played yet. *Revisit if* a disc's angle choice is lost
  or wrong at a playlist start, or a BD-J disc's position goes wrong after an angle change.
- **Picture-in-picture: Firefox can't key an H.264 window, and secondary audio changes with a brief refill** (spec
  `docs/superpowers/specs/2026-12-03-secondary-video-design.md`). Secondary audio (DTS Express on the owner's discs,
  or Dolby Digital Plus) is added to the primary audio before the output's buffer, which only takes what comes after
  what it holds, so turning it on or off re-reads at the current time as an audio track switch does, where a player
  changes at once. It is added at its own level with the primary unchanged (the streams' mixing gain metadata is not
  read), follows PSR14 alone (players also have a "secondary audio" setting that must be on; Seikō has none), is
  not checked against the primary streams the disc says it may be mixed with, and has not been heard on a real disc
  yet: DTS Express decoding was compared with FFmpeg's on one of the owner's streams, and the fixture's stream is
  Dolby Digital Plus because nothing free encodes DTS Express. Secondary audio on a sub-path of its own is not
  read. A window's luma key reads the decoded Y plane; Firefox hands WebCodecs frames over as RGB, where luma under
  black is gone, so there an H.264 window is drawn whole, its keyed-out area black (Chrome and Safari key it, and a
  VC-1 window is keyed everywhere). Only windows carried in the main clip and timed on the main path are shown
  (every one in the owner's library); an asynchronous window from a clip of its own (sub-path type 6) and PiP
  subtitles are not. A NAS quality level drops the secondary streams, so there is no picture-in-picture below
  Original, and no secondary audio. PSR14's size field is ignored for the metadata's scale, and BD-J's `PiPControl` cannot move or resize
  the window (unimplemented in libbluray's Java). *Revisit if* a disc's window sits or scales wrong, a disc
  needs the size field, or a commentary is too loud or too quiet against the film.

## Deinterlacing

- **How it decides.** Interlaced video (480i, 576i and 1080i by the CLPI's format) goes through a WebGL2 deinterlacer
  on the canvas path. Live footage is deinterlaced to the field rate (bwdif); 3:2 film, hard or soft pulldown, is
  reassembled to 23.976; a cadence detector chooses per scene and falls back to video when the pattern breaks.
  *Revisit if* a disc is misjudged (telemetry's `deinterlace` shows the mode, locks and breaks).
- **After a seek, film is recognised late.** The detector needs about three 5-frame cycles (about 0.5 s) to lock, and
  shows field-rate pictures until then. Left, because a wrong early lock would be worse than half a second of video mode.
- **Faint combing under 3 px isn't counted.** Sharp near-vertical edges moving 1 to 2 px a field don't pass the
  detector's combing measure, so a nearly still scene may be woven, with faint jaggies. *Revisit if* it is noticed on a
  real disc.
- **A play item change flushes the deinterlacer.** The item's last frames are kept, and the detector locks again
  after the change, so film is field-rate for about half a second at the start of each item.
- **A lost WebGL context falls back to woven frames for the session.** The playlist is reread from the current time
  and its frames are drawn as the decoder gives them; telemetry's `deinterlace.woven` says why.
- **A playlist that starts progressive draws a later interlaced play item woven.** Whether a playlist goes through
  the deinterlacer is decided at its start, from its first clip; this holds for H.264 and for MPEG-2 and VC-1 alike.
  *Revisit if* a disc mixes them.
- **On a software WebGL renderer, deinterlacing is plain line doubling on the CPU.** Where WebGL draws in software
  (SwiftShader in Chrome without a GPU, Mesa's llvmpipe, Microsoft's Basic Render Driver; read from the
  `WEBGL_debug_renderer_info` renderer name once, at the first interlaced playlist) the GPU deinterlacer ran about
  400 ms behind the audio (measured with SwiftShader on a Mac, even after its fall-back). There each field is made a
  whole picture on the CPU instead (`FieldBob`, `deinterlace/cpu-bob.ts`: the field's lines kept, the others the
  average of their neighbours) and shown at field rate, and telemetry's `deinterlace.cpu` names the renderer. It has
  no film detection, so telecined film plays at field rate with its 3:2 judder, and no motion-adaptive weaving, so
  still detail flickers a little where bwdif would keep it sharp. Measured in Chrome forced onto SwiftShader on a Mac:
  57 pictures a second for 1080i at 29.97, in sync with the sound (`deinterlace.spec.ts`). The line interpolation runs
  on the engine worker's thread, which also presents the pictures. On a GitHub runner (4 cores, no GPU) it keeps
  field rate, 51 to 53 pictures a second; with Chrome forced onto SwiftShader there too, which also composites the
  page on the emulated GPU, it took 16 to 25 ms a frame and showed 5 to 17 pictures a second. So
  `FieldBob` watches what becomes of its pictures and steps down for the rest of the playlist when the presenter
  drops more than a quarter of a window of 60 (counted while playing on a visible page, after 30 to settle): to one
  picture a frame (its first field), then, if that still drops as many, to the frames woven (telemetry's
  `deinterlace.cpuStep`: `field`, `frame` or `woven`). A 50 Hz display drops a sixth of 59.94 pictures and stays at
  field rate. The first second or so of such a playlist still drops pictures, before the window is full. *Revisit if* film on such machines matters: the CPU cadence detector
  (`metrics-cpu.ts`) could pick the film frames.
- **Firefox on macOS deinterlaces H.264 with softer colour at moving edges.** Its WebCodecs decoder gives H.264 frames
  as BGRX (RGB), not YUV planes. `framePlanes` converts them back to I420 on the CPU (`rgbToI420`: 7.6 ms a 1080
  frame in Firefox on an Apple silicon Mac, about a quarter of a core at 29.97; an older Mac will take longer), taking each chroma row from one field, but Firefox has already blended the two fields' chroma in its RGB, as
  Safari's decoder does (below), so video at field rate scores 36.3 dB against the bwdif reference where Chrome scores
  50.9 (film 45.3, Chrome 46.3). Other browsers give I420 (Chrome) or NV12 (Safari); MPEG-2 and VC-1 come from the WASM
  decoder as I420 everywhere. *Revisit if* the colour fringes show on real discs: a GPU conversion would save the CPU
  time but not the blended chroma.
- **Safari's decoder blends the fields' chroma of an interlaced frame.** Measured on Mac Safari (WebKit) with
  `disc-interlaced` 00000: the planes its WebCodecs `VideoFrame.copyTo` gives for frame 60 (NV12) have luma identical
  to ffmpeg's decode of the same frame, but chroma differs on 9% of samples (up to 154 levels): where a chroma sample
  equals the rows above and below it, WebKit's matches (all but 0.06%); where it doesn't, 82% differ, and a least-squares
  fit puts about a third of the next row (the other field's) into each row. Chrome's I420 planes match ffmpeg's exactly.
  The deinterlacer's own chroma handling is checked exact against a CPU reference in I420 and NV12 with field-distinct
  chroma (`tests/e2e/deinterlace-gpu.ts`), so the tint on fast-moving coloured edges in Safari (15 px on the fixture's
  bar) comes from the frames it is given. *Revisit if* it shows on a real disc, or if WebKit's decoder changes.
- **At a playlist's end the telemetry's mode reads video early.** The end-of-playlist flush starts the detector over
  about 0.4 s before the last pictures show; the pictures themselves keep their mode.

## Menus (HDMV)

- **Menu sounds are verified on synthetic data only.** `disc-menu` carries a `sound.bdmv`; none of the local discs
  has one. *Revisit when* a disc with menu sounds is available.
- **Menu timing follows a player, with three calls of Seikō's own** (spec
  `docs/superpowers/specs/2026-12-03-menu-timing-design.md`; audit [C1](real-player-audit.md#c-menus-interactive-graphics), [C2](real-player-audit.md#c-menus-interactive-graphics), [C6](real-player-audit.md#c-menus-interactive-graphics), [C9](real-player-audit.md#c-menus-interactive-graphics)). A button's commands wait
  for its activated sound for two seconds at most; the composition timeout removes the menu at once, without the
  page's out-effect; and a selection timeout that comes while a pop-up menu is closed, or while a page effect runs, is
  dropped. None of it has been watched on a real disc: the synthetic discs carry no timeouts. *Revisit when* a disc
  that uses them is available, or a menu feels slow after a button press.
- **The capability registers say what Seikō can do, from one public source for the Ultra HD bits** (spec
  `docs/superpowers/specs/2026-12-03-honest-capabilities-design.md`; audit [A1](real-player-audit.md#a-what-seikou-tells-the-disc-about-itself), [A2](real-player-audit.md#a-what-seikou-tells-the-disc-about-itself), [A4](real-player-audit.md#a-what-seikou-tells-the-disc-about-itself), [A7](real-player-audit.md#a-what-seikou-tells-the-disc-about-itself)).
  The other initial PSRs are libbluray's `bd_psr_init` defaults, including profile 2 with secondary video and audio
  (A3; "Picture-in-picture" under Video); the region (PSR20) and the languages and country (PSR16-19) come from the
  person's disc preferences (below). A 3D disc sees a 2D player unless a 3D output is chosen and the device decodes
  both views in time ("3D Blu-ray, first stage" under Video); an Ultra HD disc is told
  the player plays Ultra HD and the display takes it (always, since the picture is scaled to the window), HDR10 only
  while the display reports HDR, and never Dolby Vision, HLG or HDR10+; PSR15 says stereo only on a stereo output and
  leaves out TrueHD and the DTS-HD extension where only cores are decoded. The Ultra HD bit meanings are Kodi's, found
  on discs by its developers; no specification text is public. Seen on a real disc (2026-12-04): the local Ultra HD
  BD-J disc, on a display without HDR, now shows its own notice about connecting an HDR television, with an OK
  button, before its logos, as on a player; a disc that insists on an HDR or 3D display may show its warning or
  another playlist where it used to start, and `?capabilities=all`
  (for the page's life) answers as libbluray does, as before. *Revisit if* an Ultra HD or 3D disc of the owner's
  shows a warning or the wrong version, or picks a worse audio track on a stereo output.
- **Menu keys are not checked against UO masks at libbluray's default restriction level (RELAXED)** inside the
  navigator; the player refuses masked keys and controls one layer up with a notice. A real player prohibits the user
  operation only, never the equivalent navigation command, and so does Seikō. The `chapterSearch` bit is parsed and
  checked nowhere, because the player has no chapter-by-number control on a disc (audit [B5](real-player-audit.md#b-navigation-and-the-hdmv-program)).
- **Resolved: the navigation timer, Still Off and the masks (2026-12-03).** Audit [B1, B3, B4, B5 and B8](real-player-audit.md#b-navigation-and-the-hdmv-program)
  ([spec](superpowers/specs/2026-12-03-nav-timer-still-off-masks-design.md)). `SetNVTimer` now counts PSR9 down and
  runs its movie object at 0, stopping on a title change; Play or Next releases a still (Still Off); Play from a
  pause is checked against `pauseOff`; an HDMV title's menus take no input while the viewer has paused, with a
  notice; and a viewer's seek or skip into another play item with `random_access_flag` lands at that item's start.
  The timer is off for the libbluray comparisons (`NavigatorDeps.navTimer`), so no golden changed. Left open: the
  timer counts wall-clock seconds and so runs through a pause (a player's rule was not found); the playlist-level
  `random_access_flag` is parsed and not acted on; none of this has been watched on a real disc, since no disc of
  the owner's is known to use the timer or mask Still Off. *Revisit if* a menu that should time out stays, a disc
  moves on while paused where a player would wait, or a seek lands at the start of a part unexpectedly.
- **Resolved: menu button animation ran at the wrong speed (2026-12-03).** Audit [C3](real-player-audit.md#c-menus-interactive-graphics): the frame intervals were
  libbluray's (2136 ticks for a 23.976 fps frame of 3753.75, the 50 and 59.94 fps entries one code early, times the
  animation frame rate code plus one). The player now steps a button's animation at the video frame rate divided by
  the page's code, with exact frame lengths, and with code 0 shows only the first object of each button state and
  animates nothing. libbluray's timing is kept behind `GraphicsControllerDeps.libbluray` (`NavigatorDeps.igAsLibbluray`)
  for the vm-trace comparison, so no golden changed. Left open: the synthetic menu disc's animated button has code 0,
  so it no longer animates in the player and its animation is exercised only by the libbluray comparison; page
  effects keep their own durations, unchanged. A survey of 500 discs of the owner's library (2026-12-03) agrees with
  the code 0 rule: of 4,595 pages with code 0 none has a button state of more than one object, and every page with
  animated buttons has code 1 to 4 (2 the most common). Checked by unit tests; the speed is not yet watched on a real disc. *Revisit if* a disc's
  buttons animate too fast or too slowly, or a button that should move stands still.
- **Resolved: menus across updates (2026-12-03).** Audit [C5, C7 and C8](real-player-audit.md#c-menus-interactive-graphics) ([spec](superpowers/specs/2026-12-03-menu-updates-design.md)). An acquisition
  point that repeats the menu on screen (the same pages at the same versions) changes nothing, a move to a button the
  page lacks or has disabled keeps the selection, and a standard-definition menu or PG subtitle is drawn over the
  video's rectangle with BT.601. The menu rules are off for the libbluray comparisons. An update within
  an epoch (a changed acquisition point, a Normal Case set) keeps the page on screen and, while its button is still
  enabled, the selection; a page whose version rose gets its default enabled buttons back, a call of Seikō's own.
  Left open: TextST planes are untouched; no SD Blu-ray has been watched. *Revisit if* a menu jumps back to its
  first page by itself, or an SD disc's menu or subtitles sit in the wrong place or colour.
- **Resolved: a menu's commands could read libbluray's mark in the selected-button register (2026-12-26).** When a
  button's commands enable a button in the selected one's overlap group, libbluray writes the new id plus 0x10000 to
  PSR10 until the commands end. A chapter menu that enables its buttons and then works out from PSR10 which picture to
  show got an id no button has, and showed no picture. In the player PSR10 now holds the new button's id at once (or
  0xFFFF while none is selected), and a button that was selected before the commands and is enabled again by them
  stays selected without its auto action running again. That a player does so is inferred from this one menu. This
  differs from libbluray on purpose, is off in the comparisons with it (`NavigatorDeps.igAsLibbluray`), and changed no
  golden. Checked by unit tests on a menu built like the disc's; the owner has since seen the disc show its pictures.
  *Revisit if* a menu relied on its auto-action button's commands enabling that same button again to run them again:
  they no longer do, with or without disabling it or enabling another button of its group in between.
- **Fast forward, fast reverse and frame step, first stage (2026-12-04).** Audit [B10](real-player-audit.md#b-navigation-and-the-hdmv-program) ([spec](superpowers/specs/2026-12-04-trick-play-design.md)). Fast forward
  and reverse run at 2, 4, 8, 16 and 32 times: playback pauses and pictures are shown in turn, each a seek to where
  the speed has got to by the wall clock, with no sound, at every speed (many players play 2x smoothly, with sound).
  Play goes on at normal speed, Pause stops on the picture, the playlist's end plays out so the disc's program goes
  on, and at the start playback goes on from there. Frame step shows the next picture while paused, by a seek, so
  each step decodes from the last key picture. Both are refused where the disc masks forward or backward play, and
  a BD-J title that asked for the Fast forward or Rewind key gets the key instead. Slow motion (second stage, the same day) plays at a half down to a sixteenth of the speed with
  no sound: the session is re-read without its audio and the clock runs on the wall clock at the rate; Play goes
  back to normal speed with the sound, by another re-read. A step back is a seek one frame period before the
  picture on screen. Where the video plays in the page's video element (HDR discs),
  slow motion plays the element at the rate the clock block carries (since 2026-12-04, unit tests only; its slowest,
  a sixteenth, is the least `playbackRate` Chrome takes). Left open: a step back assumes even frame periods, so on pulldown
  material it can repeat a picture or skip one; after a step forward the time shown is that of the picture
  stepped from plus a millisecond, so it can read a frame earlier than the paused time did; smooth 2x with sound is not built; a BD-J title is told the rate of the viewer's scan or slow motion (`BDJ_EVENT_RATE`, since 2026-12-04); how many pictures a second show depends on the source (a slow NAS route shows fewer);
  checked on the synthetic disc in three browsers, not on a DVD, an HDR disc (the element path), an encode or over
  the NAS, and not on a real disc. *Revisit if* a scan stalls or shows no picture on one of those, or a disc's
  program misbehaves after one.
- **Differences from a real player the audit found in navigation and menus (2026-12-03).** *Planned:* [roadmap, "Next up"](roadmap.md#next-up-behave-like-a-real-player); the ones
  the audit marks as leads wait for a real player to show them.
  - **Random and shuffle playlists play in file order** (audit [B9](real-player-audit.md#b-navigation-and-the-hdmv-program)). The playback type is read and not used. Rare, and a
    player's exact behaviour was not found.
  - **No smooth double speed with sound, no reverse play at normal speed** (audit [B10](real-player-audit.md#b-navigation-and-the-hdmv-program)). Fast forward and reverse,
    slow motion and frame steps both ways are built (below).
  - **A seek keeps a multiplexed menu on screen, on purpose** (audit [C4](real-player-audit.md#c-menus-interactive-graphics)). The sources say a player discards it
    and waits for an epoch start or acquisition point. A survey of the owner's library (2026-12-04) says clearing
    would only lose menus: of 2,550 discs, 2,344 have preloaded menus, which a player keeps; 227 have a menu in the
    video stream, nearly always on a clip under 30 seconds (435 of 515 clips looked at; 3 are 10 minutes or longer).
    All 106 clips scanned carry the menu once, as an epoch start at the clip's start, with no acquisition point
    after it, so a cleared menu could not come back before the clip restarts. *Revisit if* a disc is found whose
    menu repeats within a clip, or a menu is seen staying where a player removes it.
- **IG in sub-paths is read whole when its playlist opens** (`_preload_ig_subpath`), which reads the whole sub-path
  clip; clips over the preload limit show no menu. *Revisit if* a disc carries a large IG sub-path.

## Subtitles

- **No season batch of Anime Tosho picks on an encoded episode.** The search offers **Also get the other episodes**
  only on a disc. On an encode, Up next finds the next episode's pick by the release file's own episode number and the
  next encode's source disc and playlist, while a batch numbers the season's episodes (absolute numbering mapped) and
  targets each episode's copy on the playing disc, else the first copy the season lists, so on a season numbered 13
  to 24, or an episode with several copies, its picks would never be reused. *Revisit if* encodes should get it: make
  the batch target what `pickNextEncode` asks for.
- **A season batch can fetch a different copy of an episode than Up next plays.** For an episode on more than one
  disc, the batch targets the playing disc's copy, else the first copy the season lists (`batchTargets`), which need
  not be the copy Up next on a disc goes to. Nothing breaks: Up next picks that copy itself, a second fetch of the same
  file and track. *Revisit if* episodes on several discs are common enough for the second fetch to matter.
- **An Up next pick of a batch item still queued counts against the hourly limit.** Only an item already started is
  joined without counting; one still queued is picked anew. It happens only while the batch is held behind another
  interactive pick. *Revisit if* viewers reach the limit this way.
- **TextST text direction: right-to-left and vertical text draw left to right.** libbluray decodes a region's text flow and only logs that it is unsupported; Seikō does the same, since the BD-ROM specification isn't public and no disc here uses one. *Revisit when* a disc does.
- **A TextST font that fails to load draws nothing for its dialogs.** libbluray still draws the dialog's background boxes; here a clip whose fonts all fail (a missing file, a corrupt font) shows no box, and telemetry's `textst.errors` counts it.
- **After a seek or a PG stream switch, a subtitle comes back only if it began at most about 5 s before the target.**
  The pipeline reads the PG PID alone from the EP entry 5 s before the target (`PG_SEEK_LEAD_US`, never before the
  play item's IN time), so the display set on screen at the target is drawn at once; libbluray shows nothing until the
  next one. The lead costs up to about 5 s of extra stream bytes per seek while PG is on. Checked by unit tests, not
  yet on a real disc. *Revisit if* a seek with subtitles on feels slow over a slow NAS link (shorten the lead).
- **Resolved: a subtitle was cut at every play item change (2026-12-03).** Audit [D3](real-player-audit.md#d-subtitles-pg-and-textst): the plane and the
  decoder were cleared at every play item, as libbluray does. Now, at a seamless change (connection condition 5 or
  6) to an item with the same PG stream, the decoder waits for the next clip's first display set: an Epoch Continue
  with the composition number of the last set before the change goes on with the epoch, and the subtitle stays on
  screen; any other set, a jump or a change of stream starts over as before (`PgSegmentDecoder.seamlessBoundary`,
  `PgStreamControl.playItemStarted`). The libbluray comparisons keep libbluray's reset. Left open: when presentation
  reaches the change before anything of the next clip has been read, the subtitle is cleared and drawn again when the
  set arrives; PG on a sub-path still resets at every play item; treating connection condition 6 as 5 is a reading of
  the patents, not a quoted rule. Checked by unit tests, not yet on a real disc. *Revisit if* a subtitle that spans
  a chapter or branch point blinks or disappears there.
- **Differences from a real player the audit found in PG and TextST decoding (2026-12-03).** *Planned:* [roadmap, "Next up"](roadmap.md#next-up-behave-like-a-real-player). Two
  more are under Video: a PG switch to a sub-path stream re-reads the playlist (D1), and Ultra HD palettes (D6, with the overlay gain).
  - **Stream selection: a disc program's own request is not checked** (audit [D4](real-player-audit.md#d-subtitles-pg-and-textst), built 2026-12-03, spec
    `2026-12-03-stream-selection-design.md`). The audio and subtitle streams a playlist starts with are now chosen
    by a player's procedures (what can be played, the language, surround on a surround output), and the viewer's pick
    of a stream that can't be played is ignored. What is left: a `SetStream` command or a BD-J selection still writes
    the register unchecked, as in libbluray, and is corrected at the next play item; a player may refuse it at once,
    which needs checking on one, since discs set a feature's stream while a menu's playlist plays. With no audio
    language chosen the first playable stream plays whatever the output (a player would prefer a surround one):
    deliberate, so that a disc never starts on a surround dub over a stereo original. A NAS server older than the
    **Show subtitles** preference keeps "As the disc sets" on the device only.
  - **Resolved in part: sub-path streams placed by their SubPlayItem** (2026-12-11, audit [D5](real-player-audit.md#d-subtitles-pg-and-textst),
    spec `superpowers/specs/2026-12-11-sub-path-places-design.md`). Every clip entry of a sub play item is kept, and PG on a
    sub-path is read from the SubPlayItem playing, at its own time by the sync fields. *Left open:* TextST still takes
    `items[subClipId]` on its own timing (its drawing is compared with libbluray's), and sync fields that place nothing
    (a `syncPts` outside its play item) fall back to the old reading. No disc here has PG on a sub-path with times of
    its own, so it rests on unit tests.
- **Resolved: the PG decoder accepted a partial display set after a reset, and drew palette entry 0xFF (2026-12-03).**
  As a player does (audit [D2](real-player-audit.md#d-subtitles-pg-and-textst),
  [D7](real-player-audit.md#d-subtitles-pg-and-textst)), a decoder that holds no epoch (after a seek, a stream switch or
  a play item change) now ignores Normal Case sets until an Epoch Start or an Acquisition Point, and palette entry 0xFF
  of a PG stream is always transparent. The comparisons with libbluray turn both off (`pgAsLibbluray`,
  `PgSegmentDecoderOptions.libbluray`); the committed goldens pass either way. Left open: a PG stream on a sub-path is
  still fed from epoch starts only, not from acquisition points, so after a seek its subtitle can come back later than
  it could; and entry 0xFF is not forced transparent for IG menus or TextST, where the only source is the same
  libbluray comment. Checked by unit tests, not on a real disc.
- **A season batch of Anime Tosho picks finds no episodes on another edition than the season's own** (spec
  `2026-12-09-subtitle-downloads-design.md`). The NAS works out a batch's episodes from the catalogue's season, which
  holds its preferred edition's discs (`titleUnits`, `batchTargets` in `server/src/routes/fansubs.ts`). A disc playing
  that is another edition (or another copy the season doesn't list) is in no season there, so the preview counts 0 and
  "Also get the other episodes" doesn't show; a single pick still works. A movie gets no batch either. *Revisit if*
  someone watches a series from a second edition and wants its subtitles fetched ahead.
- **A subtitle file dropped on the player before a playlist plays is ignored** (the file belongs to the open disc).
  Files added while a playlist plays are remembered per disc on this device, with their placement and offset, and
  come back on a resume (places, `PlaceStore`).
- **SRT is verified on synthetic data only** (unit tests and `tests/e2e/subtitles.spec.ts`); no real-world SRT corpus
  is tested. Encodings other than UTF-8 need the user's choice in the encoding prompt (no detection).

## ASS subtitles

- **An `.mkv` picked or dropped on the player loads its text tracks and fonts, not its PGS tracks** (spec
  `docs/superpowers/specs/2026-11-24-mkv-subtitles-design.md`; the store holds text subtitles only). The MKV of a NAS
  encode is different: its ASS and PGS tracks and attached fonts load (`packages/engine/src/encode/mkv-subtitles.ts`).
  An owner's release upload (the season screen's form) keeps a track's original on the NAS and lines it up there; where
  the aligner answers `none` (or the line-up fails, such as a disc whose audio won't decode) it shows at the release's own
  timing, marked "couldn't line up", and SRT tracks are never lined up (they count as at their original timing, with
  no mark). Fonts the store can't take (WOFF2, no bytes, a repeated name) or past an upload's 50 MB are left out and
  the upload is marked "no fonts". Fonts come from files picked or
  dropped with the script, from its `[Fonts]` section, from the subtitle store and from Anime Tosho; a family none of
  those supply is taken from the device's installed fonts when it has it (below), and a family that is still missing
  is replaced and named in a notice.
- **Lines in a font installed on the device are measured by the browser, so their layout can differ slightly from
  libass's** (`packages/ass/src/device-fonts.ts`, an addition to the port). CSS `local()` loads such a face by its
  full or PostScript name (each family is asked for its regular, bold, italic and bold italic faces by their usual
  names), with no access to its tables: the ascender and descender are the browser's font box, every character
  counts as covered (the browser's own fallback draws one the face lacks, where libass would use DejaVu Sans), there
  are no GSUB ligature clusters, and underline and strike-out use typical proportions. Safari offers only fonts that
  ship with the system, not ones the user installed; iPhone and iPad ship Arial, Times New Roman, Trebuchet MS,
  Verdana, Georgia and Courier New, while Android usually has none of the Windows fonts fansubs name. At most 32
  families are looked up per subtitle set, and a style whose lookup takes over 3 s counts as missing. The
  libass comparison (`npm run test:ass`) runs with device fonts off, as libass's harness has no system fonts.
- **WOFF2 fonts are not accepted** (Brotli and table transforms); `.ttf`, `.otf`, `.ttc` and `.woff` are. A local
  pick ignores WOFF2 files, the subtitle store refuses them at upload (the upload screen says to convert them to TTF
  or OTF), and fansub font packs leave them out. Fansub fonts are TTF/OTF. *Revisit if* a release ships WOFF2.
- **An encode can carry a WOFF2 font the player can't use.** Fonts dropped on the player are filtered to `.ttf`,
  `.otf`, `.ttc` and `.woff` (`FONT_EXTENSIONS` in `packages/engine/src/controller/drop-files.ts`), but the encoder
  accepts `.woff2` among the subtitle helper's own files (`encoder/src/subs/release-cache.ts`) and attaches it to the
  MKV (`encoder/src/subs/episode-subtitles.ts`) and packages it (`encoder/src/package/package.ts`), and the engine's
  MKV font filter (`fontAttachments` in `packages/engine/src/encode/mkv-subtitles.ts`) passes it to the ASS renderer,
  which counts it unreadable, so its family falls back like a missing font. *Revisit if* WOFF2 is decoded (then accept
  it on drop too) or if the encoder should refuse or convert it at upload, as the subtitle store does.
- **An MKV whose Cues miss only a track's last blocks loses those blocks.** `textTrackBlocks`
  (`packages/matroska/src/text-blocks.ts`) reads an ASS track block by block through the Cues when its blocks'
  ReadOrder values run exactly 0..n-1, which shows a block skipped in the middle (the file is then walked cluster by
  cluster) but not blocks missing at the end: ReadOrder still runs 0..k-1, and those lines are left out. Muxers cue
  every subtitle block or none, so this needs a file cut or rewritten oddly. *Revisit if* a real release shows its last
  lines missing (a walk would then be the fix, at the cost of reading the whole file).
- **`Comment`, `Picture`, `Sound`, `Movie` and `Command` events are skipped**, as libass skips them. The legacy
  `Effect` field's `Banner`, `Scroll up` and `Scroll down` are drawn as libass draws them (since 2026-11-24).
- **Right-to-left text is not reordered or joined.** The port lays glyphs out in logical order, left to right
  (`reorderText` in `packages/ass/src/layout.ts`), and draws each character on its own, so Hebrew runs come out
  mirrored and Arabic letters are placed by advances that do not match the isolated forms drawn. Measured against
  libass on a probe script (Hebrew, Arabic and mixed lines in DejaVu Sans, with `Encoding` 1 and -1): 124 layout
  differences and 33610 differing pixels in one frame. libass reorders each style run with FriBidi and shapes it with
  HarfBuzz, and reorders across runs with its whole-text layout, which `Encoding: -1` turns on. The design for
  closing this is `docs/superpowers/specs/2026-12-03-ass-glyph-source-design.md`.
- **Lines break at spaces only (and `\N`, `\n`), as libass breaks an ASS script.** libass uses libunibreak only when
  the player turns on `ASS_FEATURE_WRAP_UNICODE`, which is off by default because VSFilter doesn't break that way
  (mpv turns it on for converted subtitles, not ASS scripts), so the harness's libass is built without it and CJK text
  without spaces wraps only at the frame edge, in libass and here alike.
- **Fonts without TrueType hinting instructions space their glyphs slightly differently from libass.** libass's
  shaper loads glyphs hinted, so FreeType runs its auto-hinter on such fonts and the advances follow the snapped stem
  edges: about 1 px per glyph at the 256 px shaping size, up to ~1 px across a short title on screen. Porting the
  auto-hinter is out of scope. In the HDMV_DISC_A corpus this is Chalk Board (the episode title card); it is recorded in
  that fixture's `exceptions.json` and is the only difference left (57 layout differences and 3 frames, all in 2
  events). Glyph shapes are unaffected.
- **Small text keeps up to 1/16 px of Chrome's glyph snapping.** Chrome draws text under about 256 device px from a
  glyph cache that snaps the baseline to whole pixels, so masks are supersampled until text reaches that size, at
  most 8×. Text animated in shape every frame (the direct path) is drawn the same way on the GPU but blurred by the
  canvas filter with one deviation for both axes.
- **Not drawn as libass does:** a border with `\xbord` ≠ `\ybord` on turned or sheared text is widened before the
  turn, as libass strokes it, except on a run so large that its layout canvas would pass 4096 × 4096 px at its
  supersampling, where it is widened along the frame's axes; in an animated event an unequal border
  is widened along the frame's axes on every frame, and a run whose shape changes every frame (rotating or scaling)
  is drawn straight onto GPU canvases from its second frame on, where `\be` is a Gaussian of variance 0.5 px² per
  pass, unless the host sets
  `exactReshaping` (`AssRendererDeps`), which draws both as libass does at several milliseconds a frame for a reshaping run (measured
  in Chrome on a Mac: a turning 90 px sign with `\be2` 0.2 ms the fast way and 9 ms exactly; turning text with an
  unequal border 17 ms and 42 ms). The player leaves it off; the libass comparison turns it on. Every other run takes
  libass's box passes for `\be`, but on a canvas padded by 3σ + 3 px (libass pads a run's bitmap by at most 5 px for `\be`
  (`ass_be_padding`) beyond the rasterizer's tile-rounded box, and every pass drops what spreads past that edge, so a
  large `\be` such as `\be20` keeps a little more of its faint outer halo here: measured on the `be-large` fixture
  (`\be4` to `\be40`), a ring 1 px wide at 1 or 2 levels of 255 on some sides. libass sizes a glyph's bitmap from its
  outline's points, off-curve control points included, so matching it needs the glyph outlines; `@` fonts get no vertical glyph forms (HarfBuzz's `vert` and `vkna` features: CJK punctuation
  in fonts that carry them), though their glyphs are turned and advanced as libass does. *Revisit if* a real file
  shows the difference.
- **Verified against one real script so far** (HDMV_DISC_A episode 1, its 18 fonts, 2340 sampled times; local gate
  `ASS_LOCAL=1`). The 19 committed synthetic fixtures cover the tag set. *Revisit* by adding scripts to
  `fixtures/local/ass/`.

- **The local corpus gate needs Docker and the developer's files**, so CI runs only the synthetic fixtures. *Revisit*
  if a freely licensed real-world script with fonts becomes available to commit.

## Video shaders

- **The final scaler is bilinear (the canvas draw), not mpv's Lanczos.** Anime4K does the real upscaling; what is
  left is a small resize to the window. *Revisit if* the difference is visible.
- **PREKERNEL runs in gamma light**, as the video is delivered; mpv's linear-light option is not implemented.
- **Shaders are compiled as GLSL ES 3.00, which rejects desktop-GLSL habits** such as implicit int to float
  conversion, so some non-Anime4K shaders fail to compile (the error shows in the menu). *Revisit if* a wanted
  shader needs a rewrite pass.
- **Unsupported directives are rejected when the file is added:** `COMPUTE`, `TEXTURE`, `PARAM`, `BUFFER` and
  `OFFSET` (the Anime4K files use none of them), more than 16 `BIND`s per pass, and files over 4 MiB.
- **No in-memory fallback when IndexedDB is unavailable:** the menu opens but sets cannot be chosen that session
  (errors are logged). Chrome's private windows still provide IndexedDB, so this is rare. *Revisit if* users with
  blocked site storage need shaders.
- **`ShaderStage.available` is fixed when the stage is built.** A shader set forces the canvas path only where shaders
  can run, and the engine judges that once, when it builds the stage; a WebGL context lost later still counts as
  available, so a set then keeps video on the canvas though no shader runs. *Revisit if* context loss is seen (read
  the stage's state at each choice of path).
- **`unavailable` is discovered only when a set is first chosen:** the engine creates the WebGL2 backend lazily, so
  until then the menu lists sets as usual, and only after the first choice does it show the unavailable message.
  *Revisit if* users on such browsers find the late message confusing (probe at startup).
- **A pass skipped for an error mid-chain lets later passes bind a same-named texture saved earlier by another
  file,** where libplacebo fails the whole hook. Not reachable with Anime4K.
- **A transient render error (for example a closed `VideoFrame`) turns the set to `error` until it is selected
  again,** instead of costing one frame. *Revisit if* it shows up in practice (treat `InvalidStateError` as per-frame).
- **Resolved: GitHub CI runs the shader E2E tests.** `ubuntu-latest` Chrome provides WebGL2 float render targets
  (SwiftShader) with no extra flags; the fixture-shader tests ran and passed on PR #1 (2026-10-16). The tests still
  skip with a logged reason if a runner lacks them, and the Anime4K and sync tests stay behind `SHADERS_GPU=1`.
- **Note (behaviour, not an issue): `MAIN` is the visible size,** for example 1440x1080 for an anamorphic frame
  (coded 1440x1088, display 1920x1080), as `texImage2D` of a `VideoFrame` gives; confirmed by the Task 1 spike.

## BD-J (milestones 5b-5e)

- **The JIT was removed (2026-12-14).** A compiler of hot Java methods to JavaScript (`jvm/jit.ts`, spec
  `docs/superpowers/specs/2026-11-24-bdj-jit-design.md`) was built on 2026-11-24 and passed the conformance suite with
  every method forced through it, but measured no faster at start-up in Chrome, WebKit, Firefox and on an iPhone, and
  on an Apple TV (JavaScriptCore with no JIT, where compiled JavaScript is interpreted too) start-up was 2.3 s slower
  with it on. It stayed off in the player, and every change to the interpreter had to be carried into it, so the
  owner chose to remove it when the interpreter's speed work began (spec
  `docs/superpowers/specs/2026-12-14-bdj-interpreter-speed-design.md`). It is in the git history before that work.
- **Thread stacks are scanned conservatively.** The collector cannot tell a number on a thread's stack or in its held
  list from a reference, so a number that looks like one keeps that object alive. This costs memory only, never
  correctness. *Revisit if* a disc's heap grows with no cause a leak check finds.
- **The Java heap has a limit by memory profile, and a full heap throws.** The block grows to 256 MB on a desktop and
  96 MB on a phone or tablet. At the limit the four allocating instructions (`new`, `newarray`, `anewarray`,
  `multianewarray`) end the time slice so that a collection runs, then try once more; if there is still no room Java
  gets an `OutOfMemoryError`, as on a JVM with a fixed `-Xmx`. An intrinsic that finds no room hands the call to its
  bytecode, whose allocating instruction gets that collection and retry. A native's own allocation (a string or an
  array a native makes) gets neither: it throws `OutOfMemoryError` at once, even when the heap is full only of
  garbage a collection would free. A class's statics object is taken from the reserve when the heap is at its limit,
  and class loading throws `OutOfMemoryError` when even the reserve has no room. A disc that needs more than the
  limit fails inside Java, where libbluray's JVM would grow.
- **A class whose static fields find no room keeps its class id until its JVM is disposed.** It leaves its
  loader's class list, so its defining loader and protection domain are not kept alive by it, but each failed load
  costs one class id until the JVM goes. Statics are taken from the heap's reserve, so loading a class on a heap full only of
  garbage gets no collection and retry, and can leave too little of the reserve to make the `OutOfMemoryError`
  itself, which then stops the runtime. *Revisit if* a disc is seen to fill the heap while still loading classes.
- **With the C module, the class and method tables count against the Java heap.** A JVM made with the native
  module keeps each class's and method's record, and each method's code once asked for, in the block as untraced
  objects: about 0.26 MB after start-up, up to about 0.8 MB with every method's code written.
- **The C module is off in browsers.** BD-J's C loop and its heavy natives in C (inflate, CRC and Adler, image and
  span drawing, pixels through a colour model, PNG rows, the plane copy; spec
  `docs/superpowers/specs/2026-12-15-bdj-natives-in-c-design.md`) run only where the module is switched on: tests
  (`BDJ_NATIVE=1`), the Mac's native host and the Apple TV app. Browsers run the TypeScript interpreter and
  the TypeScript natives, which with a JIT are not the bottleneck; in Node the C loop's cold round is still about 14 ms
  slower than the TypeScript interpreter's (56 against 42 ms). Both interpreters run only bytecode the typed
  verifier has passed (below), so the C module's safety no longer rests on the bytecode being well formed. *Revisit
  when* the C module is weighed for browsers.
- **A disc's Java bytecode is verified, and what that leaves open** (spec
  `docs/superpowers/specs/2026-12-16-bdj-typed-verifier-design.md`). Every method of a class that is not the class
  library's is verified by type, as HotSpot's `-Xverify:all` does, at its first call rather than when its class
  links; access, class-change, loading-constraint and final-method rules are checked at resolution and link. A
  method that breaks a rule throws the error Java names for it (`VerifyError`, `IllegalAccessError` and so on) and
  the player shows the `bdj-verify` notice once per disc. `BDJ_VERIFY=off|count|on` (tests and tools only) changes
  the mode; `on` is the default. Over the library copies (176 BD-J discs) the start-up and the generic key script of
  the library check refuse nothing, in either interpreter, and give every disc the verdict it had before the
  verifier. What stays open:
  - **Structured locking is not verified** (the JVM specification makes it optional): a `monitorexit` by a thread
    that does not hold the monitor, and a method that returns holding one, are matters for the run time.
  - **An interface type is `Object` to the verifier**, as in HotSpot: the run-time tests at `invokeinterface`, at a
    member reached through an interface-typed name, and at `checkcast`, `instanceof` and `aastore` stay, and carry
    the proof there.
  - **Subroutine shapes HotSpot refuses are refused here too** (a subroutine with two `ret`s, return addresses of
    two subroutines meeting on the stack, a `ret` through a dead return address, and the others the corpus
    records), and a nest of subroutines deep enough to pass the verifier's work or frame budget is refused as
    `unsupported`. No disc in the library has one: all 421 distinct methods with a `jsr` are accepted.
  - **There is no cache of verdicts**: each start of a disc verifies the methods it runs again.
  - **It costs start-up time.** Measured on the Mac host with JavaScriptCore's JIT off and the C loop (Java's time to
    the first playlist, medians of three alternating runs, 2026-12-17), switching the verifier and the checks around
    it from `off` to `on` adds about 140 to 220 ms to a disc's Java start-up of 1.8 to 2.7 s, several times the 2%
    the design allowed; the owner set that budget aside on 2026-12-16, to be measured
    again after the Apple TV app's call work, with a C port of the verifier or a verdict cache on the device as the
    ways to bring it down. The figures are in the spec's last section.
  - **A disc built to be slow can stall its own start-up at link time.** The loading-constraint check's worst case
    is per name: in the worst case measured, a 74-byte class beside the largest classes a disc may define cost about
    270 ms to link under `on`, and a disc may hold many such classes under different names. Nothing but that disc's own start is slowed, and no disc
    in the library comes near it. *Revisit if* a real disc links slowly: bound the selections a link may make.
  - **A deep recursion of very large frames stops the TypeScript interpreter with a JavaScript `RangeError`**
    where Java says `StackOverflowError`: a method with `max_locals` and `max_stack` of 65,535 that calls itself
    grows the thread's value array past JavaScript's array limit before the 4,000-frame limit is reached. It was so
    before the verifier and is so with it `off`; the C loop throws `StackOverflowError`. The disc's Java stops and
    nothing outside its own objects is read or written. *Revisit when* the interpreter is next touched: bound the
    value array's growth and throw `StackOverflowError` there.
  - **A method that names a class nobody holds throws `NoClassDefFoundError` when it is reached**, as on HotSpot,
    since its verification needs the class. The static count over the library copies found 402 such methods on 68
    discs; none was reached by the library check.
  - **Reading a public static constant of `sun.misc.Unsafe` through a method handle is refused** (`unsafe-member`)
    though `getstatic` of the same field works: a handle to any member of `Unsafe` is refused to a disc, on purpose,
    rather than telling its fields apart.
  - **Three behaviours hold in every mode, `off` included**: a class loader (or `Class.forName` through one) that
    answers a class of another name gives `ClassNotFoundException` for `Class.forName` and `NoClassDefFoundError`
    when a constant is resolved; a `sun.reflect.ConstantPool` made with a null pool throws `NullPointerException` and
    one with a pool that is not a `Class` throws (`VerifyError` under `on`, else `IllegalArgumentException`), where
    the JVM used to stop with a fatal error; and `ret` through a value that is not a return address is a
    `VerifyError`.
  - **The library check covers start-up and one generic key script** on stub streams. Code past that (a feature's
    own menus, real video) is covered only by the static run over every method (`bdj-library:verify`).
  - **CI runs the BD-J suites in the default mode only**: every suite now runs with the verifier on, in the
    TypeScript interpreter. No job runs them with `BDJ_VERIFY=off` or `count`, on the C loop (`BDJ_NATIVE=1`) or
    under `BDJ_GC_STRESS=1`; those are run by hand.
  - **The C module is still off in browsers** (above), so a browser runs the verified bytecode in the TypeScript
    interpreter.
  *Revisit if* a disc shows the `bdj-verify` notice, or start-up time is weighed again.
- **The C loop finishes some calls itself, and what it leaves to TypeScript** (spec
  `docs/superpowers/specs/2026-12-17-bdj-c-calls-design.md`). With the C module on, the loop serves 54 calls of the
  class library without handing them back to JavaScript (26 of them since 2026-12-17: drawing spans and images, the
  two CRCs, `Inflater.inflateBytes`, string, stream, list and big-integer routines and four that allocate once; eight
  since 2026-12-25: `fillRect` and seven of `Rectangle`'s plain field methods); each has a
  TypeScript twin that stays the definition, and the two are compared by differential tests. What stays open:
  - **The PNG decoder's CRC in C computes the standard CRC and does not read the class's own `crc_table`.** The
    TypeScript twin falls back to that private table when it is not the standard one, so code that altered it would
    get other CRCs on the C loop than on the TypeScript interpreter. The table is a private static of a trusted boot
    class and no class library build alters it.
  - **The inflate streams' table costs 20 KiB in every heap's header, even where the C module is off,** and at most
    64 streams run in C; an `Inflater` opened beyond that inflates in TypeScript, as every one did before. The table
    maps the handle `Inflater.init` gives out (before any stream exists) to its C stream. *Revisit if* the heap's
    header is weighed again: size the table to the stream slots.
  - **`Unsafe.compareAndSwapLong` stays in TypeScript.** Its twin answers false without storing when the field is
    an `int`, `float` or `double`, and C cannot tell a long field from the offset alone. A narrower call on one known
    class (`AtomicLong`'s value) could come later.
  - **Large objects go back to TypeScript after some collections.** `bdj_alloc` refuses any size over 256 bytes
    while the large free list is not empty, so a long `String` from bytes, a long `copyOfRange` or a large array's
    `clone` is left to TypeScript then (with an exit), though it is still correct.
  - **Neither interpreter checks an array's element kind on a store.** The C loop's element stores and the
    TypeScript interpreter's `iastore` (through `checkIndex`) test the index against the array's length but not that
    the array is an `int[]`, so a `byte[]` passed where an `int[]` is expected is written past its end. Verified disc
    code cannot reach this: the type checker refuses such code, and the class library's private helpers that take
    arrays are not accessible to a disc. Unverified class-library code, a test's stand-in, a forged slot, or
    `BDJ_VERIFY=off|count` can. It was so before these calls moved into C and was left as found. *Owner's call*
    whether to add the check to both interpreters.
  - **What still leaves the loop.** On the Mac host with the JIT off, the calls handed back to TypeScript fell from
    1,492 to 689 ms of BDJ_DISC_A's Java start-up, 972 to 592 ms of BDJ_DISC_B's and 631 to 389 ms of its menu change
    (Java's time 2,592 to 1,892, 1,942 to 1,558 and 999 to 834 ms; the spec's section 8). What is left is the
    class loader's natives (`defineClass1` alone about 60 to 75 ms a start-up), each first call into the disc's own
    code (about 100 ms a start-up), `String.intern`, reflection, stack traces, synchronized `StringBuffer.append`
    and, in a menu change, `Object.notifyAll` and `Object.wait` (177 ms of the change's 389). Resolution (`RESOLVE`,
    575 to 619 ms a start-up) is now as large as every handed-back call together. *Revisit when* the Apple TV
    measurement picks the next of resolution, the scheduler, the hooks or the verifier's cost.
- **Some of BD-J's drawing and image work stays in TypeScript with the C module on.** Only the common cases moved
  into C: the `DirectColorModel` with eight contiguous bits a component (and no premultiplied alpha) and the
  `IndexColorModel`; 8-bit PNG rows (RGBA, RGB, palette and grey); and the SRC, SRC_OVER and XOR rules. Other colour
  models and bit depths, the CLEAR rule, and any rule the intrinsic does not know run in TypeScript as before, as does
  any call C refuses. An image drawn with uneven rows (cut by the source or the back buffer differently on different
  rows) goes to C one row a call, with the per-row work in JavaScript. A browser's graphics plane is a shared buffer
  the module cannot reach, so there the back buffer is copied into it in TypeScript; only a native host that maps
  the plane copies it in C. On the measured discs none of these is a visible cost. *Revisit if* a disc's menus are
  slow on the native host in one of these cases.
- **A thread whose frames are in the block has a smaller stack and costs heap.** A thread given its values and frame
  records in the block (`jvm/native/threads-native.ts`) holds at most 1,048,576 slots of values (8 MiB) and 4,000
  frames, where a thread run by the TypeScript interpreter has the same frame limit but values that grow without one,
  so a deep recursion of methods with hundreds of locals each can throw `StackOverflowError` sooner there. Each such
  thread takes about 68 KiB of the Java heap from its start (64 KiB of values, 4 KiB of frame records, the record),
  more as it grows, given back when it ends. *Revisit if* a disc is seen to overflow there and not on the TypeScript
  interpreter, or to start enough threads that their areas crowd the heap.
- **The Java heap's block never shrinks, and its free space is not merged.** A small request is served only from its
  own size class's free list (or the block's unused end), and large free spans are split but never joined, so over a
  long session the block's size can creep toward the sum of each size class's peak use rather than the peak of the
  whole. The phone memory budget checks do not count the block. *Revisit when* a long replay has measured the
  block's growth, and decide it with the native loop's allocator.
- **With no JavaScript JIT the interpreter is about 8% slower than before the objects moved into the block, and a
  collection takes tens of milliseconds.** A field, array element or class read through a typed array costs a few
  nanoseconds more than a JavaScript property read when nothing is compiled; a collection at 6 to 9 MB live takes 40
  to 80 ms there (2 to 5 ms with a JIT), nearly all of it the sweep's walk over dead objects; `new` costs 350 ns
  where it cost 212. Measured over the whole change the slowdown is 8.1% (with a JIT, none). The owner accepted 5.7%
  for the move into the block itself on 2026-12-14, because the native loop follows, and the 8.1% total on
  2026-12-14 for the same reason. *Revisit if* an Apple TV menu stutters at a collection.
- **Stress mode has limits.** Memory reused by an object of the same class hides a stale reference from the check,
  and the instruction loop's fast paths read the block directly, so they are checked only where a value crosses a
  boundary (a native's argument, a store through `object.ts`, a slice boundary). A thread that holds more than 10,000
  entries outside any native scope throws in stress mode only, as a leak.
- **5c timings (Chrome, production build, this machine).** Time from opening the disc to the first frame of the
  title's playlist, as `bdj.firstFrameMs`:

  | Disc | Warm | Cold |
  |---|---|---|
  | BDJ_DISC_A | 4,934-4,988 ms (5 runs) | 5,006-5,013 ms |
  | BDJ_DISC_B | 843-884 ms | 875-916 ms |

  The margin to the 5 s target on BDJ_DISC_A is 12-66 ms. About 4.0 s of its time is the disc's own animation and a
  `Thread.sleep(3000)`; about 0.7 s is interpretation. On a slower machine the local 5 s check may fail. 5e left
  the JIT (spec 5c section 4.7, stage 2) out, by the user's choice (start-up behaves fine); built on 2026-11-24, it
  measured no faster and was removed on 2026-12-14 (the entry above). Stage 1 (intrinsics) replaced the 5b figure of about 26 s in Node.
- **5d responsiveness and start-up (Task 11; Chrome, production build, this machine).** Menu responsiveness is
  telemetry `bdj.inputLatencyMs` (last, max, count): from a key press or click reaching the engine worker to the next
  presented frame whose BD-J plane holds a publication made after it. The first publication presented after an input
  answers it (and any earlier one still waiting): BD-J cannot say which flush answers which input, so on a menu that
  animates by itself an input that changes nothing is answered by the next animation frame; one unanswered for 5 s is
  dropped. The main thread to engine worker hop is not included, and the measure ends at the OffscreenCanvas draw,
  so up to one vsync of display after it is not counted either. Arrows and Enter on BDJ_DISC_A's main menu and on
  BDJ_DISC_B's picker and main menu show in 3-23 ms (bar 200 ms; `local-bdj-menus.spec.ts`). BDJ_DISC_A's menu has no
  mouse handling: a click is forwarded and the ignored-tap rule opens the remote. Its buttons lie along the bottom edge,
  under the player's control bar while that shows, so a click there hits the bar. Pointer moves stay forwarded for the
  whole BD-J title as spec §4.2 says: about 4.7k bytecodes (well under 0.1 ms) of Java per move, so not gated.
  Start-up: BDJ_DISC_A warm `firstFrameMs` went from median 4,966 ms (max 4,997, 5 runs) to median 4,790-4,828 ms (max
  4,800-4,916, three sets of 7 runs) through intrinsics and loop hooks for the start-up path. Most of BDJ_DISC_A's Java
  time before its animation is the JDK opening its signed jar again and again: each `JarFile` parses the 32 KB
  manifest and verifies the signature file (PKCS7 parse, RSA), about a third of the interpreted time. That count
  matches HotSpot (ruling R10): up to the first `selectPlaylistN`, libbluray on HotSpot constructs a `ZipFile` on
  `00000.jar` 5 times (a JVMTI breakpoint on `ZipFile(File, int, Charset)` in the bdj-trace image), and so does our
  JVM (5 `ZipFile.open` calls), in the same order. No cross-open cache was added: JDK 8 keeps verifier state per
  `JarFile`. About 4.0 s of the 4.8 s is the disc's own animation and `Thread.sleep(3000)`.
- **Open on purpose in the JVM core.** Weak and soft references hold strongly, reference queues stay empty and
  finalizers never run. `long` is a `bigint`. A failed `invokedynamic` call site re-links on each execution (JDK 8
  behaviour, not JVMS §5.4.3). Deep method-handle nesting (about 60k) can overflow the JS stack. There is no network
  (5e): the URL handlers and socket classes are in `rt-bdj.jar`, and every connection fails as it does in HotSpot with
  no network (`natives/net.ts`: an unknown host, then "Network is unreachable"; `localhost` resolves and refuses), so
  a disc's BD-Live check fails cleanly and the disc carries on. The libbluray harness runs offline too (5e ruling R7).
  `SecureRandom` has no entropy source (no `/dev/urandom`), so its first use fails. Signed disc JARs are checked as on
  HotSpot: the JDK's `JarVerifier` and `SignatureFileVerifier` check the signature block and the entry digests, and
  libbluray's `VFSCache.isJarVerifiable` strips the signature of a JAR that fails, which then runs unsigned. libbluray
  itself enforces no BD-J authentication: the signer is never checked against the disc's root certificate
  (`BDMV/CERTIFICATE/app.discroot.crt` is not read), the permission request files (`bluray.*.perm`) are mounted but
  not used to grant anything (`BDJSecurityManager` applies one fixed sandbox to every xlet), and
  `DSMCCObject.getSigners` is unimplemented. We run the same code, so the same holds here. The JVM verifies every
  disc class's bytecode and checks access, class changes and final methods as HotSpot does (below).
- **Disc preferences are per person, and Auto leaves audio and subtitles to the disc.** Each person sets audio,
  subtitle and menu language, country and region (Disc preferences, spec
  `docs/superpowers/specs/2026-11-16-disc-preferences-design.md`), kept on the NAS with their player settings and in a
  copy per pairing on each device. The page resolves them (`src/ui/disc-preferences.ts`) and the engine writes them to
  every disc's registers as it opens, as libbluray's `bd_set_player_setting(_str)` does at `bd_open`. Auto audio and
  subtitles send no preference (PSR16/17 keep libbluray's "none"), so a disc starts as its makers set it, usually in
  its original language, where libbluray's examples pass the system language: an anime disc with an English dub would
  otherwise start dubbed in an English browser (owner's choice, 2026-11-16). Auto menu language and country come from
  `navigator.language`, and Auto region from the country through a fixed table (A: the Americas, Japan, Korea, Taiwan,
  Hong Kong, Southeast Asia; C: China, Russia, Central and South Asia, Mongolia; B otherwise). A disc without a program
  starts on the first playable audio stream in the preferred language, as libbluray's `_update_clip_psrs` would choose
  it. A change applies from the next disc opened. A NAS from before disc preferences keeps them on each device only.
  The BD-J replay and the library check still pass the libbluray harness's fixed settings (`HARNESS_SETTINGS`).
- **Open on purpose in 5c.** A new BD-J worker and JVM start for every BD-J entry, where libbluray keeps one JVM
  across HDMV and BD-J handoffs (deviation 5). The audit found that this loses nothing a real player keeps; what is
  lost is the xlets' shutdown, the next entry. The HDMV Navigator is dropped, not suspended, while BD-J runs, so
  libbluray's resume of a suspended object across a BD-J title is lost on mixed discs (deviation 6). The mixed
  HDMV/BD-J synthetic disc has no vm-trace golden, because that harness's libbluray has no JVM (deviation 12).
  SEEK and PSR8 report the requested position, not the EP-map-aligned one, and END_OF_PLAYLIST fires once per
  presentation end where libbluray fires once per open (deviation 13). JVM timers run on the real clock while the
  Node replay's player uses a virtual clock (no effect seen). The intrinsics' loop hooks are pinned by checksum to the
  committed jars: a rebuilt class library fails loudly until the hooks are re-checked. `openDisc` and `loadClips`
  have no read-concurrency cap.
- **Resolved: xlets get `destroyXlet` when BD-J stops (2026-12-03).** Audit [F1](real-player-audit.md#f-bd-j)
  ([spec](superpowers/specs/2026-12-03-bdj-shutdown-design.md)). A stop of a session that keeps saved data now runs
  Java's shutdown first (libbluray's `_stop_bdj` and `bdj_close`, for at most 2 s), then saves what it wrote; before,
  Java was halted where it stood and a bookmark or setting a disc saves in `destroyXlet` was lost. The player does
  not wait for it. Left open: a player may wait much longer than 2 s; a session whose saved data could not be
  loaded is still ended at once; no synthetic disc writes in `destroyXlet`, and it is not watched on a real disc.
  *Revisit if* a disc with Java menus forgets where you were or what you set after you close it.
- **Resolved: user operation masks under a BD-J title (2026-12-03).** The viewer's pause, seek, skip, audio,
  subtitle, angle, picture-in-picture and secondary audio controls are refused where the title's, the playlist's or
  the play item's mask forbids them, as under an HDMV title, and the page is told the mask (audit [B4](real-player-audit.md#b-navigation-and-the-hdmv-program), from a
  tutorial's account and libbluray's combined mask, not a quoted specification). Before, nothing was refused there
  (libbluray's RELAXED level). *Revisit if* a disc with Java menus refuses pause or a seek in its main feature
  where a player allows it.
- **Resolved: playback keys a BD-J title asks for (2026-12-03).** Audit [F2](real-player-audit.md#f-bd-j)
  ([spec](superpowers/specs/2026-12-03-bdj-playback-keys-design.md)). In an interactive BD-J title whose key
  interest table asks for Play, Pause, Next, Previous or the secondary audio or video toggle, the key goes to the
  title's applications (pressed, then released) and the masks don't apply to it. One departure from a player: when
  no application receives the key (no listener for it, no focused scene), Seikō performs the operation itself
  under the masks, where a player does nothing. Fast forward and Rewind are sent too (2026-12-04). Left open: Stop, Still Off and the subtitle
  toggle are not sent (the player has no such keys); a menu that holds the focus and ignores Pause leaves Pause
  doing nothing while it is up, as on a player; not watched on a real disc. *Revisit if* Pause, Play or the
  chapter buttons do nothing on a disc with Java menus where a player's remote works.
- **Disc directory listings are sorted (5c).** `listBdFilesN` (and the VFS's other directory listings, `vfs.ts`)
  return names in sorted order, where libbluray returns readdir order. A folder the browser hands over has no
  canonical readdir order, so sorted is the one order that is the same on every run and machine.
- **A BD-J mark just after the start point is reported, where libbluray skips it.** libbluray's
  `_find_next_playmark` takes the first mark whose packet lies after the read position, and a mark's packet is the EP
  entry at or before it, so after opening or seeking a playlist a mark later than the start but inside the same EP
  interval (under about a second away) is never reported. A disc's top menu waited for exactly such a mark: it opens
  its background loop at one mark and draws the menu on the next, 0.25 s later, so Top Menu showed the loop with no
  menu, in libbluray too. Under BD-J the player takes a mark later than the start as the next one whatever its packet,
  as a player that reports marks by time does (`nextMarkAt` in `player.ts`). HDMV keeps libbluray's rule, because its
  marks only update the chapter PSR, which libbluray reads from the packet, and vm-trace compares those. *Revisit if* a
  BD-J disc's library check diverges from libbluray on a mark in the first second after a playlist starts.
- **BD-J input (5d).** Keys, clicks and taps reach Java as libbluray sends them (`bd_user_input`,
  `bd_mouse_select`), and 5c's "menu isn't shown yet" notice is gone. While the BD-J plane shows anything, a tap or
  click on the video goes to the disc; on an empty plane it shows or hides the controls (desktop: play/pause). A tap
  on a shown menu that brings no reaction within 0.2 s (constrained profile 0.5 s) opens the on-screen remote, with a
  notice once per menu. A reaction is a plane publication or anything Java sends (a call or a background still), so
  a menu that animates on its own counts every tap as taken. Deviations: libbluray's `bd_user_input` blocks until
  Java has taken an event; ours does not, so the BD-J worker's event queue merges a held key's repeats (and pointer
  moves) beyond 8 pending, never other events. Pointer moves are not logged, like PTS. Escape/Back is not sent to
  Java: libbluray defines no Back key (`keys.h`) and Java drops unknown codes; Escape stays with the player UI. The
  remote opens by itself once per menu, with the notice; one the user closes stays closed until the next menu.
  Against a real player (audit [F2](real-player-audit.md#f-bd-j), [F3](real-player-audit.md#f-bd-j)): the key interest table and the playback keys are built (below, "Playback keys"),
  and so are a key's press and release as two events and the colour keys (below, "BD-J keys, rates and a stop").
- **BD-J keys, rates and a stop, as a player (2026-12-04).** Audit [F3, F4 and F6](real-player-audit.md#f-bd-j)
  ([spec](superpowers/specs/2026-12-04-bdj-keys-rate-stop-design.md)). A remote key reaches Java as its press when
  it goes down and its release when it comes up, with no typed event (libbluray sends pressed, typed and released at
  once, and the libbluray comparisons still do); a tap on the on-screen remote is a press and a release together; a
  mouse click is unchanged. The four colour keys are sent: R, G, Y and B on the keyboard under a BD-J title (G is
  then green, not the angle key) and four buttons on the on-screen remote. A rate Java sets is played with the player's fast forward and reverse (the nearest of 2 to 32 times) or slow
  motion (the nearest of a half to a sixteenth; normal speed on the element path), and when that is not the rate
  asked, the one played is announced back. A start after a stop opens the stopped playlist again where it was, or where a seek made while
  stopped put it; libbluray's Java closes the playlist at a stop and a start then found nothing. Left open: Java's own fast rates show pictures in turn with no sound, as the
  viewer's do, and none was tried on a real disc; a release is lost when the key comes up
  outside the page; what a player shows between a stop and a start was not found (Seikō clears the picture).
  Checked on the two local BD-J discs: arrows and Enter on their menus answer as before. *Revisit if* a BD-J menu
  stops answering a key, acts twice on one, or a video starts again by itself after a menu stopped it.
- **Touch over a disc menu, HDMV or BD-J (5d, rulings R12-R15).** A tap on the picture goes to the disc; a tap off
  it (any letterbox or pillarbox band), an HDMV tap that hits no button, a BD-J tap Java ignores (remote too), or a
  long press (500 ms, at most 10 px of movement; never sent to the disc) brings up the controls. In a menu, empty
  control-bar space passes clicks through, a pointer move wakes the bar only near the bottom edge, and keys that go to
  the disc don't wake it (R9, R11). The long press is tested only through CDP touch in Chrome and in the gate's unit
  tests, not on real iPhone or iPad hardware: the device gate never needed it (its fallback taps a letterbox band
  instead).
- **Local BD-J discs against libbluray (5d).** `tests/local/bdj-menus.test.ts` drives BDJ_DISC_A (main menu to PLAY,
  and to CHAPTERS, chapter 2) and BDJ_DISC_B (language picker, English, main menu, PLAY) to the feature and compares
  the control calls and the plane at every settled point with libbluray's committed runs (`tests/bdj/golden/local/`).
  One check is restricted: BDJ_DISC_B saves its playback position in GPR 518/519 about once a second during the
  feature, and the values depend on when that timer fires, so its writes after the feature's playlist starts are left
  out on both sides; that both sides made some is still checked, and its start-up writes of 0 are compared
  (`#! vary gpr 518 519 after playlist 800` in its script). Intermediate animation frames are not compared (ruling R3). At rest with no input,
  neither disc's menus flush: 0 flushes in 15 s in libbluray on BDJ_DISC_A's main menu and on BDJ_DISC_B's picker
  (43 s) and main menu, and in ours one repeat of the settled frame in 10 s, so animated menus do not defeat the
  ignored-tap rule on these discs (ruling R6). Found on the way and fixed: `java.awt.event.ContainerEvent` and ten other
  classes were missing from the class library; a still play item did not hold under BD-J (BDJ_DISC_B's picker plays
  over an infinite still); a mark at the first play item's IN time never reached Java (`_find_next_playmark` works on
  packets, and the first item starts at packet 0, before that mark's EP map entry).
- **BD-J file budget on phones and tablets (5d, ruling R16).** Under the constrained memory profile, the BD-J file
  system's memory mounts (`/tmp/` with libbluray's copies of the disc's JARs and the files it extracts from them,
  `/persistent/`, `/buda/`) hold at most `bdjVfsCacheBytes` (64 MB; the device gate measured 4.6 MB on the iPhone,
  so it stayed). A write beyond it fails as on a full disk (IOException "No space left on device", logged once with the path and the budget),
  so a disc whose BD-J files exceed it fails to mount its app and falls back to the picker. libbluray has no such limit,
  and desktop has none. The local discs use 4.4 MB (BDJ_DISC_A) and 1.4 MB (BDJ_DISC_B).
- **5d start-up and the device gate (2026-10-18).** `bdj.firstFrameMs` for BDJ_DISC_A (BDJ_DISC_B is under
  1 s on desktop and about 4.6-5.3 s on the iPhone and iPad):

  | Where | Warm | Cold | Bar |
  |---|---|---|---|
  | Desktop Chrome (local files and disc server) | about 4.8-4.96 s (medians 4.8-4.92 s) | 4,976-5,034 ms | 5 s warm |
  | Mac Safari 26.6.2 (disc server) | 4,888-4,964 ms | 5,039 ms | 5 s warm |
  | iPhone 17 Pro, iOS 27.2 (disc server, solo) | 8.3-9.0 s | 10.8 s | 10 s target, 15 s blocker |
  | iPad Pro 12.9" 5th gen, iPadOS 27.0.1 (disc server) | 9.5 s | 11.6 s | 10 s target, 15 s blocker |

  Desktop passes with a thin margin (tens of ms; a loaded machine goes over, 5,441 ms seen). The iPhone meets the
  10 s target warm and misses it cold by 0.8 s, well under the blocker; the iPad misses it by up to 1.6 s cold. Most
  of BDJ_DISC_A's time is its own animation and `Thread.sleep(3000)`; about a third of the interpreted part is the JDK
  re-verifying the signed `00000.jar`, as HotSpot does (R10). With the iPhone and iPad gate run concurrently on one
  disc server the iPhone took 12.7-20.3 s; that was the shared connection, not the player. A JIT (5c spec
  section 4.7, stage 2) was thought the lever; built on 2026-11-24, it measured no faster on the Mac in Chrome,
  WebKit or Firefox, nor on this iPhone on 2026-11-24, and is off (entry at the top of this section). Menu responsiveness: at
  most 68 ms on every device (bars 0.2 s computer, 0.5 s iPhone). Ten minutes in the menus (200 inputs) brought no
  reload on the iPhone, the iPad, the iPad Simulator or Mac Safari; desktop Chrome and Firefox stayed 120 s.
  Measured device memory stayed well under the constrained budgets (class bytes 1.33 of 4 MB, VFS 4.6 of 64 MB,
  stills 0 of 16 MB), so none was changed. The Java heap (about 38 MB of `int[]` on BDJ_DISC_A) and the JVM's
  own JS structures (about 95 MB, mostly parsed constant pools) are not budgeted; a compact constant-pool form is the
  next lever if a phone needs it. Firefox ran BDJ_DISC_B only (no HEVC, spec 4.5).
- **Buffering behind a BD-J menu over the disc server (Task 14c).** On the iPhone the menu playlist (BDJ_DISC_A's
  `00149`) sat in `buffering` at 0:00 for several seconds after the menu was drawn, while `RemoteSource`'s read-ahead
  filled, with the spinner over a still menu. Taps now pass through the spinner, so the menu works, but the wait
  itself is a start-up and read-ahead question for the remote route that 5d did not address.
- **BD-J text (5d).** FreeType 2.13.2 is built to WASM from Ubuntu's patched source, the version libbluray links in the
  harness, and `freetype-golden.json` / `text-golden.json` (`tests/bdj/fonts/`) hold its glyphs and what libbluray's
  compiled font and text natives return and draw. Those two goldens cover TrueType fonts only; CFF outlines are
  covered by the synthetic menu disc, whose disc font is Source Sans 3 (OpenType CFF, OFL) and whose plane hashes are
  in the bdj-trace golden. No CI job regenerates `freetype-golden.json` or `text-golden.json`
  (`npm run bdj-trace:freetype-golden` / `bdj-trace:text-golden` by hand): CI rebuilds `freetype.wasm` and checks it
  against them through Vitest only.
- **HAVi background stills (5d).** libbluray never draws `HStillImageBackgroundConfiguration.displayImage`; we draw
  the still under the video, decoded by the browser. Gaps, as in libbluray: no `HPermissionDeniedException`,
  `HConfigurationException` or `IOException` is raised, the background colour is not drawn, and the scaling flag is
  ignored. A failed decode clears the still, but a missing file keeps the previous one, and a still survives a title
  change inside one BD-J entry. `HBackgroundImage(byte[])` and `HBackgroundImage(URL)` work since 5e (Task 2):
  `sun.awt.image.ByteArrayImageSource` and `URLImageSource` are in the class library, and `natives/havi.ts` reads the
  bytes or a `file:`/`jar:file:` URL inside the BD-J file system (library discs use both).
- **JPEG decoded in Java goes through the browser's decoder (audit [F8](real-player-audit.md#f-bd-j), built 2026-12-04).** The class library has the
  JRE's `JPEGImageDecoder`, whose native hands the file to the browser (`natives/jpeg.ts`), so a JPEG image Java loads
  (an AWT image, or a JPEG `HBackgroundImage` on `load()`) decodes. Its pixels can differ by a level or two from a
  JRE's libjpeg, a picture over 4096×4096 fails to load, and GIF (optional on a player) is still not decoded. No disc
  here loads a JPEG, so it is checked by unit tests only.
- **Differences from a real player the audit found in BD-J's media and library classes (2026-12-03).** *Planned:*
  [roadmap, "Next up"](roadmap.md#next-up-behave-like-a-real-player).
  - **`Player.stop()` closes the playlist** (audit [F4](real-player-audit.md#f-bd-j)), so a later `start()` has nothing to resume. A JMF player
    returns to its prefetched state and starts again from the current media time.
  - **Video scaling and positioning** (audit [F5](real-player-audit.md#f-bd-j)) *is built (2026-12-04):* the video is drawn at the rectangle and clip
    region Java sets. *Left:* on the element path (HDR discs) the rectangle applies only under HDR overlays, and the
    clip region not at all; `PiPControl`'s placement is as libbluray has it; unchecked on a real disc.
  - **`setRate` reports rates it does not play** (audit [F6](real-player-audit.md#f-bd-j)). A player returns the rate it really set.
  - **`HSound`** (audit [F7](real-player-audit.md#f-bd-j)) *is built (2026-12-04):* a clip in the format of `sound.bdmv`, from the disc, a jar or
    saved data, is played, looped and stopped. *Left:* the format rests on the audit's source, not on a disc seen
    here (a file in another format is logged and stays silent); the gain and panning controls do nothing.
  - **`MediaTimeEventControl.notifyWhen`** (audit [F9](real-player-audit.md#f-bd-j)) *is built (2026-12-04):* the listener is told once as playback
    passes its time, looked at every 20 ms. A time playback jumps over is not reached, which players may do
    differently.
  - **Fidelity only** (audit [F10](real-player-audit.md#f-bd-j)): no signature or permission checks, the virtual package never updates, the BDJO's
    required profile and version are not checked, `FrameAccurateAnimation` runs on a 40 ms sleep, `SecureRandom` fails
    and `javax.crypto` has one class, and some HAVi classes are stubs.
- **Annotation reflection is unsupported in the class library.** `rt-bdj.jar` has no
  `sun.reflect.annotation.AnnotationParser` (nor `MethodRepository`), so `getAnnotation` and friends throw
  `NoClassDefFoundError`. BD-J targets Java 1.3/1.4, which has no annotations; the JVM itself keeps the attributes,
  and a TypeScript test checks their bytes.
- **The class library is collected from traced runs (5d, Task 14b).** `bdj-classlib:collect` lists the classes
  HotSpot loads while running the synthetic and local discs, plus a constant-pool scan. A class reached only on a
  path those runs never took is missing: `ThreadLocalRandom`, reached only when a `ConcurrentHashMap` CAS race was
  lost, stalled about one boot in 60 until it was added, and Xerces error and validation paths may still miss
  classes. The scan follows constant-pool references only, not reflection. A missing class fails loudly
  (`NoClassDefFoundError` in the log), and a boot that stalls on one dumps every Java thread at the 20 s timeout.
  5e collected again over the start-up files of every BD-J disc in the NAS library (offline, ruling R7), with a
  keep-list of classes added by hand: `rt-bdj.jar` went from 4,619,640 to 4,919,980 bytes (+6.5%; `classes.txt` from
  1,870 to 2,085 entries), precached by the service worker for every visitor. The license check found one third-party
  family the notice did not name: `sun/text/normalizer/**`, behind `java.text.Normalizer`, derives from ICU4J;
  `pack.sh` now writes the JDK's ICU notice as `THIRD_PARTY_ICU`, and `NOTICE` lists it.
- **Ignored taps on the iPhone gate (Task 14c, 2026-10-18).** On the iPhone, BDJ_DISC_A's tap on the menu centre was
  never counted as ignored. The cause was not the reaction window: idling in BDJ_DISC_A's main menu for about 45 s through the
  real Player (local replay, playlist 00149 behind it) brings no control call, no register write and no plane change
  after the menu settles, so the 0.5 s window has nothing to catch and the reaction rule is unchanged. The tap never
  reached the engine: the disc server's read-ahead held the menu playlist in `buffering` on the iPhone, and the
  buffering spinner, centred on the picture, took the tap, so it only woke the controls. The spinner now passes taps
  through (`pointer-events: none`). The gate's fallback (tap Remote when the first tap opens nothing) tapped an
  idled-out control bar, so the tap fell through to the picture; it now shows the controls first and records what lay
  under the first tap (`firstTap.tapTarget`).
- **Replays across a host sleep (5e, Task 7e).** Node's clock on macOS counts the time the machine sleeps. A replay
  (`replayPlayerBdj`, the local menu tests, the library check's runs) that the host slept through found every wait
  and timeout expired when it woke, and failed as a step or run timeout after about 1,000 s. That caused the ~1,100 s
  BDJ_DISC_A runs and the four local tests that failed at ~1,000 s during 5e Tasks 7b and 7c: each run's wall time
  matches a lid-closed sleep in `pmset -g log`, and 120 loaded runs (76 of them jittered) never stalled. A turn of the
  replay loop over 20 s (`LOOP_GAP_MS`) now ends the run at once as void, naming the gap and the CPU used in it; a busy
  gap is reported as a blocked event loop instead. Keep the machine awake (`caffeinate -i`, lid open) for long local
  runs.
- **The BD-J start-up timeout counts only visible, awake time (5e, Task 7f, ruling R22).** The 20 s timeout (ruling
  R7: no playlist selected, no visible plane and no background still since the boot) is spent in ticks of at most 1 s
  (`STARTUP_TICK_MS`, `session.ts`) on the wall clock (`PlayerDeps.wallMs`, `Date.now`). While the page is hidden
  (the `visibility` command, sent at start and on every `visibilitychange`) no time is counted and no tick runs; a page
  shown again sets a fresh tick, since browsers throttle a hidden page's timers. A tick that comes 5 s or more later
  than it was set for (`STARTUP_SLEEP_GAP_MS`: the host slept, or the engine worker did not run) restarts the 20 s and
  logs `BD-J start-up timeout restarted`. A hang while visible and awake still falls back at 20 s, after the thread
  dump. *Revisit if* a blocked engine worker (not a sleep) turns out to hold a hung boot past 20 s for long: each
  restart needs a 5 s gap, so only a worker that keeps stalling for 5 s at a time would delay the fallback.
- **The BD-J start-up timeout does not count time the BD-J worker waits on its own I/O (5e, Task 7g).** A disc opened
  from the NAS had Java waiting on its JAR and resource reads (shared with the engine's clip read-ahead) for about
  87% of the counted time, about 10 s on a good link, so a slower link went past 20 s and fell back to the picker
  with nothing hung. The worker now sends `io` (pending or not) when it starts or stops waiting on a disc read, the
  storage scopes or FreeType and the fallback font (`IoWatch`, `bdj-worker.ts`). A change is sent at the next event
  loop turn only if it still holds, so reads answered from memory send nothing. While a read is pending the session
  counts nothing. The class library was never counted: the timeout is armed once it has arrived. The first
  playlist's log line gives the time counted and the time spent waiting on reads. A hang with no read pending still
  falls back at 20 s. The first `selectPlaylist` of a warm open over the NAS came about 11 s after Play. Most of that
  was the engine's check that the main title's clip isn't encrypted: its 6 KB read started read-ahead through the
  clip (128 MB on desktop), and Java's reads queued behind it. The check now peeks (`ByteSource.peek`: exactly its
  range, no read-ahead), in the engine and the BD-J worker alike. On a local disc served at 40 Mbit/s with 40 ms of
  latency, the first `selectPlaylist` came 7.2 s after Play instead of 19.2 s, with the link idle for the last 1.4 s.
  Java's reads still share the link with playback once a playlist plays; *revisit if* a menu over a playing clip is
  slow to draw.
  - **No single timeout bounds a wait.** One HTTP read can take about 70 s or more: 30 s (`REQUEST_TIMEOUT_MS`), then a
    401 and a token refresh of up to 10 s, then another 30 s, and a 503 can add one more request. Each scope load
    can take 3 s (12.5 s on a NAS disc, ruling R28). The FreeType wait includes compiling it. Java may also retry a
    read that keeps failing, or read in a loop as its way of hanging.
  - **The ceiling is the real bound (ruling R26).** Waiting on I/O pauses the timeout for at most 120 s in all per
    boot (`IO_PAUSE_CEILING_MS`, `session.ts`). Past that it counts as usual and is logged once, so such a disc
    falls back 20 s of counted time later, with the thread dump. The legitimate waits measured on the NAS were
    8–18 s.
  - **After the timeout is disarmed or has fired,** the worker sends no more `io`. A selected playlist, a visible
    plane or a still disarms it (`StartupWatch`); the thread-dump request marks it as fired.
  - A worker that dies without an `onerror` while a read is pending falls back only through the ceiling.
  - *Revisit if* a disc needs more than 2 minutes of reads before it shows anything: it would fall back.
- **A context passed to doPrivileged is always honoured (5e, Ruling R20).** Our `doPrivileged(action, context)` keeps a
  caller-supplied `AccessControlContext` as the privileged context whoever made it. HotSpot honours one that is not
  authorized only when the caller's domain implies `SecurityPermission "createAccessControlContext"`; otherwise it
  replaces it with a single domain that has no code source and no permissions, so every check inside fails. Ours is the
  more permissive of the two, and only for xlet code that builds its own context and passes it to doPrivileged; no disc
  in the library check does. The conformance program `Security` avoids the case with a trusted caller.
- **BD-J worker slow-read log (Task 14b).** The BD-J worker logs a slow disc read only at RemoteSource's waiting threshold (`WAITING_AFTER_MS`, 3 s), with how long it waited; reads from picked files (FileSource) are not timed.
- **The BD-J library check (5e, `tools/bdj-library`).** Every BD-J disc in the developer's NAS library (166 of 2,340
  discs) runs one generic key script (`wait menu`, right, down, ok, `wait playlist any`) in our player and in
  libbluray's harness, from copied start-up files, with the real clips of the menu playlists where stub streams could
  not decide (about 43 GB read once, gently; four discs whose menu playlist is the feature stay on stubs). The last
  full check (2026-10-21): works 134, unconfirmed 14, libbluray-fails-too 18, missing-class 0, unsupported-video 0,
  stall 0, diverges 0, error 0, of 166. On 2026-11-19 libbluray's harness ran natively on amd64 for the 32 discs
  that were not `works`, and ours ran again on those whose stub clips (intros, warnings, looping menu backgrounds
  played before or behind the menu) it had looped or restarted at once, now with those clips real: 19 of them work
  as native libbluray does, which makes works 153, unconfirmed 5 and libbluray-fails-too 8 of 166. The copied menu
  clips were lost on 2026-11-16 and are stubs again, so a full check run today reads lower; compare a change against
  a run on the same data, not against these counts. The discs are named only by hashed ids, and the results stay
  outside the repo. What the verdicts can't say:
  - **libbluray fails too (8 discs).** Native libbluray with these keys and no network shows no menu, and neither
    do we. They are genuine failures, or need input the generic script doesn't give or the network; a check by hand
    on the device is what is left. The other 10 of the 18 were artefacts of the emulated harness and stub clips.
  - **Unconfirmed (5 discs).** The menu shows and ours agrees with libbluray wherever both ran, but a key step was
    never compared. On 3, ours shows the same divergence on playlist 1 that real clips resolved on 5 other discs; their
    clip is about 3.5 GB each and was not copied, so they are most likely stub artefacts. On 1, native libbluray also
    stops early, and its played clips are too large to copy (56 GB). On 1, a long opening video plays before any menu,
    in libbluray too, left for a check by hand (rulings R27, R34). On the real iPhone all 14 discs then unconfirmed
    opened (2026-10-22).
  - When a disc fails, check first whether a playlist ours selects is a stub clip in the library cache before
    suspecting the player.
  - The check compares settled planes and the calls that start something (5d R3), so a difference in animation
    frames, timing or register writes in between is not caught. A key that changes nothing in both players counts as
    agreement (R5).
- **The device check of 5e ran on one real device (rulings R27, R33, R34).** It ran on 2026-10-22 on the user's
  iPhone over the live NAS, with the iPad Simulator as the second device (no iPad at hand): the two-person saved-data
  check passed, and the 14 unconfirmed discs opened. `tools/devices/live-check.ts`'s real touches miss on the
  iPhone's player screen (a probe showed the phone places touches exactly, so it is the tool's timing, likely a touch
  sent while Safari still scrolls), so arrows and Enter were checked in desktop Chrome. Since 2026-10-27 the tools wait for the page to
  settle before each touch, hold the finger 60 ms, check where the touch landed and log a miss (`tools/devices/tap.ts`),
  and the remote's keys fall back to a DOM click after two missed touches; not yet run on a device. *Revisit* at the
  next device gate: the log says where each touch landed.
- **No HTTPS for BD-J (5e, ruling R13).** The class library has no JSSE (about 267 classes and 1.2 MB, a quarter
  more jar) for the one library disc that asks for an `https:` URL: Java finds no handler, the disc's BD-Live client
  catches the `MalformedURLException` and carries on, where HotSpot offline would fail later with another exception.
  The library check doesn't count that lookup as a missing class (`caughtGaps`). *Revisit if* a disc needs https to
  reach its menu.
- **Disc file names in the BD-J file system use a conventional spelling (5e, Task 7d).** `Vfs.discList` returns
  each disc file's name as an upper-case base name with a lower-case extension (`FileSource` upper-cases paths, and
  `Vfs`'s `originalNames` option is never passed), where libbluray lists the disc's own spelling
  (`MenuComposite1.png`, not `MENUCOMPOSITE1.png`). On the library disc where this showed, VFSCache then cached the
  file under the listed name, the disc's own `new File(dir, "...")` missed the cache and read from the disc
  instead, with no visible difference (patched to the real spelling, it behaved the same). *Revisit if* a disc
  compares listed names with its own constants: the original names would have to travel from the folder pick, the
  NAS and the WebRTC sources into the BD-J worker.
- **Playlist marks reach Java at presentation time (5e, Task 7d).** Ours reports a mark when playback presents it;
  libbluray's harness reports it at the read position, a few seconds earlier with stub or fast reads. A menu that
  waits for a mark appears a few seconds later in ours than in the harness. Not new in 5e. On one library disc
  libbluray also draws a First Play composite at about 0.9 s, before its BD-J title, that ours skips (`sync()
  ignored (overlay not open)`); the check doesn't compare that pre-menu plane, and it was not looked into.
- **Saved data (5e, `bdj/store/`): what can still be lost or late.**
  - **Browser store (ruling R16).** IndexedDB saves 100 ms after the last write (the plan said 2 s), the only way
    to keep a save made just before the page closes in Chrome and Safari, which drop the worker's pagehide flush and
    IndexedDB work started in pagehide. A write in the last 100-200 ms before closing can still be lost there.
    Firefox keeps the pagehide flush.
  - **NAS store (ruling R17).** A NAS disc's write goes to IndexedDB first (100 ms) and to the NAS 2 s later. There
    is no `keepalive` put on pagehide, so another device can miss the last seconds of a session until this device
    opens the disc again; this device loses nothing.
  - **The stop snapshot is what Java left.** On a stop (title change, close) Java is halted without `destroyXlet`
    (audit [F1](real-player-audit.md#f-bd-j), above), and the scope is saved as its files stand at that moment, possibly in the middle of a write and
    without whatever the disc would have saved while shutting down.
  - **Merges keep the newer file, never a deletion.** A 412, or a pending copy pushed at the next boot, merges per
    file by mtime, so a file one side deleted comes back if the other still has it (inherent to the NAS contract).
    A boot that falls back to this browser's copy (NAS slow or unreachable) can show Java older data, and its later
    writes then win.
  - **A device moved to another person.** Saves made for person A that are still pending stay in that browser under
    A (`nas-person:<A>`) and are pushed only if the device is A's again: not lost, not pushed, never put into B's
    store. Every put checks `GET me` first and carries `X-Bdj-Person`, so a move mid-session is caught (409
    `person-changed`).
  - **The person header falls back once per session (ruling R25).** Servers from before the guard refuse
    `X-Bdj-Person` at the CORS preflight, so a write that fails that way is retried once without it, after a person
    check, and logged. Once a write with the header has succeeded, that BD-J session never falls back; the flag is
    kept per session, not persisted (that would need an IndexedDB version bump), so a new session's first write on a
    network failure can still fall back once after a person check.
  - **Quotas.** 16 MB per scope is counted as the NAS counts it, the ustar archive with headers and padding (ruling
    R24), so the write that crosses it fails in Java at once. The NAS's 256 MB per person is only seen as a 507 after
    the put, so Java gets the IOException on its next write; the write-ahead copy is kept.
  - **A slow or silent NAS at boot (ruling R28).** A NAS disc's boot gives the NAS 12 s for `GET me`, each scope's
    GET and the person check after it (three requests one after another, so about 4 s each); the wait counts as I/O
    for the start-up timer, whose 120 s ceiling bounds it. A slow link is not a dead one: each of the disc's own
    reads may wait 30 s or more (above), so a boot can go on while the store misses its budget. A scope the NAS
    doesn't answer in time loads this browser's copy. With none, the disc starts with no saved data, and what it saves
    is kept here as a pending copy marked `unmerged` (logged as an error at the miss). That copy is not put on the NAS
    in the same session; the next boot merges it with the NAS's files winning at every path both have (ruling R29),
    so only the files the NAS lacks are added, and logs how many of this browser's files it dropped. Java wrote it
    without seeing the saved data, so a fresh progress or settings file never replaces real saved progress; what
    Java changed in such a file that session is lost. An ordinary pending copy still merges newest-wins. A flush
    asks the NAS nothing for such a copy (no `GET me`), so a dead link logs only the miss.
  - **`GET me` not answering at boot (rulings R28, R30).** The disc starts with no saved data, never with what earlier
    such sessions kept, and the session only adds to a copy kept apart (`nas-unconfirmed:<API base>#<person>`) under
    the person the NAS last named for this device in this browser (`nas-device`, by API base). That copy goes into
    the person's own (onto an empty base when theirs is already on the NAS, so files deleted elsewhere don't come back)
    only at a boot where the NAS names the same person again, and then merges with the NAS's files winning (R29). A
    boot that names another person removes this NAS's copies kept for anyone else, and any other such copy last saved
    more than 30 days ago is removed at boot (the confirmed person's own is attached however old): those saves are
    lost, never given to someone else. The cleanup runs in the background and reads only keys and the age notes
    (`nas-unconfirmed-age`), never the files. If the device moves and its new person's first boot also misses `GET
    me`, their saves are added to the copy kept for the previous person, and go to that person only if the NAS names
    them again before it names anyone else. A device never confirmed in this browser (or on that route: HTTPS and
    WebRTC have their own API bases) keeps that session's saved data in memory only. After an attach onto an empty
    base, the person's copy in this browser holds only the attached files, so if that same boot's GET then misses,
    Java sees only those, not the older picture of the NAS (round 2, M2; the NAS loses nothing, and the next boot's
    merge restores what Java sees).
  - **A conflict's merge keeps Java's file only where Java changed it (review N7).** When a save meets a newer stored
    version, the stored file replaces Java's unless Java changed that file since the snapshot being saved (or Java's
    is newer). Under an open writable handle it is replaced in place, so the handle writes on into the live file; a
    write past the replaced length extends it, and one inside it overwrites part of the stored file.
  - **The stop waits 3 s for the save (`STOP_SAVE_WAIT_MS`).** On a stop (a title change, the disc closed) the engine
    waits at most 3 s for the BD-J worker's `stopped`, then terminates it (logged). The write-ahead copy in IndexedDB
    normally lands well within that, so a stop past 3 s usually loses only the NAS put of that last save, which goes
    at the next open (the copy is pending). Only if IndexedDB itself takes longer, as a strict commit on a busy iPhone
    might, are the writes since the last 100 ms save lost.
  - **What the viewer is told (rulings R32, R32a).** The notice "This disc's saved data can't be kept right now, so
    progress you make may be lost." (`bdj-storage`, once per disc open) shows at Java's first write (a file created,
    written or deleted) into a scope kept in memory only with no copy anywhere, never at boot, so a disc that never
    writes doesn't see it; and for a write refused for room (16 MB per scope, the NAS's 507, IndexedDB's quota, the
    VFS's memory cap) and a NAS put refused for good (a 4xx that is not a conflict or a request to wait; 401
    included). A missed boot that keeps an unmerged copy (R28), a 412 that merges, a put still being retried
    (unreachable, timed out, 5xx) and a device moved to another person (its saves stay in this browser) are log-only,
    since those saves last. What can still be lost without the notice:
    - **Writes outside the disc's scopes** (`/persistent/` or `/buda/` paths no BDJO or `id.bdmv` names) last only
      the session and are logged once as an error.
    - **A put the NAS refuses for good is retried every 30 s** (`NAS_PUSH_RETRY_MS`) for the rest of the session;
      the notice shows once, and the write-ahead copy stays pending in this browser.
    - **A loss found only by the stop's save** (the session has ended, so the worker sends nothing) shows no notice;
      it is logged, and the next open meets the same condition again if it persists.
  - **A disc without a disc ID** keys its BUDA scope by a fingerprint of its BDMV file list (ruling R15), so a
    re-ripped copy with other files starts with an empty BUDA scope.
- **A resolution failure in an `invokedynamic` bootstrap's arguments is thrown as it is**, not wrapped in
  BootstrapMethodError as JVMS 6.5 says, in every verify mode (it was so before the bytecode verifier too). No disc in
  the library has `invokedynamic`; only the class library's own code reaches it. Left open: no case needs the
  wrapping yet.

## Audio

- **Lossless and multichannel audio (2026-11-24, spec `docs/superpowers/specs/2026-11-24-lossless-audio-design.md`).**
  Decisions left open on purpose:
  - **Phones and tablets play the cores** of TrueHD and DTS-HD (the constrained profile's `losslessAudio` is off):
    their output is almost always stereo, where lossless can't be heard, and the decode costs battery. *Revisit if* a
    phone is used with a multichannel output.
  - **The output's channel count is fixed when it starts** (the first play after the page loads): a device plugged
    in later may be mixed by the browser and the system (untested: which browsers do, and how), and a Sound change
    applies after a reload. *Revisit if* people
    switch outputs mid-film.
  - **A device that reports more channels than it has speakers** (an eight-output interface with two monitors, a TV
    that reports eight channels) gets 5.1 or 7.1 and loses what isn't on its front pair, dialogue included; Sound →
    Always stereo is the way out, and the help pages say so. No browser API tells the two apart.
  - **Output stays at 48 kHz:** 96 and 192 kHz lossless audio is decimated as LPCM is.
  - **Atmos and DTS:X play as their 7.1 bed** (FFmpeg decodes TrueHD to its third substream and DTS:X's XLL bed); a
    page can't pass a stream through.
  - **7.1 goes out in WAVE order** (FL FR FC LFE BL BR SL SR) as discrete channels, since Web Audio defines no
    eight-channel speaker layout; checked with fakes, the decoder's channel names and the built worklet in an
    `OfflineAudioContext` in Chrome, Firefox and WebKit (`tests/e2e/audio-channels.spec.ts`), not yet by ear on a 7.1
    system.
  - **The quality levels keep the cores** (`server/src/levels/audio-core.ts`): a level's byte plan prices the core's
    rate before anything is encoded, and a level is for a slow link.
  - **A fall back to the core mid-stream** (the lossless part failed, went silent for 2 s, rejected 8 frames in a
    row, or cost over a quarter of real time) plays the core for the rest of that stream, from the next unit, with at
    most a short glitch; it is logged and the Audio menu's mark turns to "core".
  - **DTS-HD's lossless label follows what FFmpeg decoded:** `dca` drops to the core quietly when XLL fails, so the
    shim reports the decoder's profile per packet and the menu says "core" while that lasts.
- **A play item without the selected audio stream plays silence** on the audio clock (fixed 2026-10-27): an item whose
  STN lacks the stream is filled with silence to its OUT time as soon as its read starts, and a listed stream whose
  PID never appears becomes silence once the read is 1.5 s past it (`AUDIO_ABSENT_AFTER_US`; a disc muxing audio
  more than 1.5 s behind its video would lose the start of that audio). A playlist whose first item has no audio
  takes the stream of the first item that has one. Checked by unit tests and the playback E2E, not on a real disc.
  *Revisit if* a real disc shows it.
- **Resolved: the last E-AC-3 access unit (and DTS-HD packet) before the end of input was not played (2026-11-24).**
  A group is emitted when the next one starts; at the end of input the player now asks the decoder for the one it
  held (`AudioDecoder.end`).
- **AC-3 at 44.1 or 32 kHz is ignored** (treated as no sync). Blu-ray AC-3 is always 48 kHz.
- **Secondary audio** (a Blu-ray's second stream, mixed into the first) is under "Picture-in-picture" in Video: it
  changes with a brief refill, has no player setting and no lowering of the film's sound.
- **Resolved: a seek could play a moment of the old position's sound (2026-12-03).** While a seek waited for the
  output to empty its buffer, chunks still queued for the old position were written into it, and the new position's
  sound over that stretch was skipped. It was at most what one read had queued (tens of milliseconds on a disc, the
  whole buffer on a clip small enough to be read at once, which is how it was found). The writer now drops its
  queue before the wait (`AudioWriter.stop`).
- **Resolved: 20-bit LPCM was refused (2026-12-03).** A disc may carry 16, 20 or 24 bits (audit
  [E4](real-player-audit.md#e-playlists-clips-and-audio)); a 20-bit sample is stored in three bytes as a 24-bit one is,
  and is now decoded that way. Checked by unit tests on made-up payloads, with the sample taken to sit in the top 20
  bits as tsMuxeR writes it; no disc here has such a track. *Revisit if* a real 20-bit track sounds wrong (noise would
  mean the four spare bits are not at the bottom).
- **Dolby dynamic range control is always FFmpeg's default, with no setting.** The decoder is opened without a DRC
  option, so FFmpeg's default stands, which for AC-3 applies a track's compression in full. Players have a setting whose default follows the disc
  (audit [E6](real-player-audit.md#e-playlists-clips-and-audio)); whether they apply dialogue normalisation is a lead. *Planned:* [roadmap, "Next up"](roadmap.md#next-up-behave-like-a-real-player).
- **In Safari on a Mac, real discs look slightly ahead of their sound** (the picture first), on the canvas and element
  paths alike, though the telemetry reads in sync: the sound reaches the ear later than Safari reports (wired
  headphones: 1 ms reported, `getOutputTimestamp` agrees), by an amount no browser API shows. The flash and beep of
  `scripts/make-sync-disc.ts` look together, so the gap is small; AirPods add more (160 ms reported, more heard).
  Chrome on the same Mac is in sync. Owner's check, 2026-11-16. It didn't reproduce later the same day: real sessions
  measured the picture 8 to 19 ms behind the clock. Two WebKit findings from that investigation: WebKit under-reports
  its output delay by about 10 ms, and its delay can ratchet up after page-process stalls (on a test page, 301 ms,
  until a reload; suspending and resuming the `AudioContext` doesn't clear it). The owner deferred both a stall
  counter and rebuilding the `AudioContext` after a stall until it recurs. *Revisit if* it recurs, or an audio delay
  setting (per device, set by eye) is taken up; the owner tabled it.

## Browsers and devices

- **BD-J on real discs is verified on every supported device class (5d gate, 2026-10-18).** Both local BD-J discs went from their first menu to the feature, by keys and by touch, matching libbluray's planes, on desktop Chrome, Mac Safari, Firefox (BDJ_DISC_B only: no HEVC), iPhone 17 Pro and iPad Pro 12.9" 5th gen; the cross-browser spec's §3.9 is covered. Numbers are in the BD-J section. Chrome Android was not part of the gate (only Chrome's mobile emulation). A failed BD-J boot still falls back to the playlist picker.
- **No USB route for iOS in the 5d gate (ruling R18).** Folder picks on iOS copy every file first (below), so the iPhone and iPad gate ran over HTTP (the disc server, the NAS route's client path); Blob slicing beyond 4 GiB from a picked folder stays untested on iOS.
- **iPhone element fullscreen (resolved on iOS 27.2).** Safari on an iPhone 17 Pro with iOS 27.2 has the Fullscreen API (`document.fullscreenEnabled` true), and the player's Fullscreen button put the whole player fullscreen there (2026-11-24). Older iPhones' Safari may lack it (WebKit bug 206854; iOS 26 not checked): there the button uses the video's own fullscreen (`webkitEnterFullscreen`, below), and the Add to Home Screen hint shows only where neither exists.
- **No background audio on iOS.** Playback pauses when the platform suspends audio.
- **If WebKit reports the AudioContext `suspended` only after the page is visible again,** no pause happens and audio stays suspended while the engine plays, until the user acts.
- **Firefox Android is unsupported.**
- **Android HEVC and USB OTG are unverified.**
- **The iPadOS detection is the one user-agent exception.** `navigator.platform === 'MacIntel'` with touch points in `src/ui/memory-profile.ts`, because iPadOS reports a Mac.
- **Constrained memory profile: IG sub-paths over 64 MB don't preload.** The user sees "This disc's menus need more memory than this device allows." and the disc plays without menus.
- **Picture in Picture and the video's own fullscreen show the video alone** (spec `docs/superpowers/specs/2026-11-24-iphone-fullscreen-pip-design.md`). They use the element path's `<video>`, so PG subtitles, IG and BD-J menus, a disc's own picture-in-picture window (its secondary video, drawn with the overlays) and the page's controls aren't there; added SRT and ASS files come along as plain text on the video's own text track (one cue holding what shows now; ASS override tags dropped, and events with `\pos`, `\move`, `\org`, `\clip` or drawings left out, since WebVTT can't place them). The player says which once per disc. Not done: PG as images, styled or positioned text, and a canvas capture for MPEG-2, VC-1, AV1 encodes and a shader set, which can't use them (the player names the reason). On the iPhone (iOS 27.2, 2026-11-24) the cue showed in the Picture in Picture window in some screenshots, all taken while the window's controls were up, and not in about a dozen others (controls hidden, or after a playlist change), though the track held the right active cue each time; a static test cue behaved the same, so it is WebKit's rendering of text tracks in Picture in Picture, not the cue's timing. *Revisit* by eye on the phone: whether captions show with the controls hidden. *Revisit if* signs or styling are wanted there.
- **Picture in Picture from the canvas path can take two taps.** The first tap moves the playlist to the element path (`preferElement`) and enters once the element has its metadata; Safari on an iPhone 17 Pro allows that for about a second after a tap (0.9 s worked, 2.5 s was refused), so a slower reopen (measured about 2 s on a 150 s disc over the disc server) asks for one more tap, while disc3 from the same server entered on the first. The disc stays on the element path while the presentation lasts (later playlists included) and goes back to the canvas at the same time when it ends (`preferElement` off), so an interlaced stream is deinterlaced again; during the presentation it is shown as the browser's decoder gives it. A tap answered by "tap again" that is never followed leaves the disc on the element path until another opens. Auto still keeps SDR H.264 on the canvas on phones, so the first tap usually reopens, and so does leaving Picture in Picture (a short reopen at the same time). *Revisit if* the element path becomes the phone default (the owner's call).
- **The system player's clock reads 10 s ahead.** The element plays at media time = playlist time + 10 s (`ELEMENT_TIME_OFFSET_US`), so Picture in Picture and video fullscreen show 0:10 at a playlist's start and the playlist's length plus 10 s at its end. Seeks from their scrubber land at the right place (the media source's duration is set to the playlist's end in media time). *Revisit if* it confuses people: remove the offset in the remuxer.
- **On an iPhone, the element path plays 1080i H.264 with frequent sync seeks.** In Picture in Picture of disc-interlaced the element was sought back on the clock several times a second (the sync's seek beyond 100 ms), so its motion there may stutter; closing Picture in Picture returns it to the canvas, deinterlaced. *Revisit if* interlaced discs are watched in Picture in Picture.
- **Picture in Picture on an iPhone was driven only by script.** On the owner's iPhone 17 Pro (iOS 27.2, 2026-11-24, through safaridriver) Picture in Picture opened from the button, held sync on the audio clock (mean within 5 ms, largest under 11 ms) and followed the video element's pause, play and seek, which the script called on the element as the system's controls do. The Picture in Picture window's own buttons, leaving Safari with Picture in Picture open (iOS may suspend the page's audio: "No background audio on iOS" below), and the system fullscreen player's controls were not touched by a finger.
- **A local `.iso` is in Recent discs only in Chromium.** Open .iso uses `showOpenFilePicker` there (and a dropped image gives its file handle), so Recent discs keeps the image's `FileSystemFileHandle` beside folders; Safari and Firefox pick through a file input, with no handle to keep, as for folders. A file with an unrecorded run longer than 64 MB (`MAX_ZERO_RUN_BYTES`) is refused, since the zeros would be held in memory; real discs have none.
- **Full discs can't practically be opened from a folder on iPhone or iPad.** Safari copies every picked file out of the Files provider before the page sees it: measured on iPadOS 27, a 0.40 GiB clip from a USB drive took 61 s (about 7 MB/s), so a full disc takes an hour or more on every open. No web API avoids it. The landing screen explains the wait after 1.5 s; iOS watching goes through the NAS (spec steps 2–3).
- **Offline when the network answers with an error page (fixed).** Found in the tailnet offline test: an origin that had stopped serving still answered the reload with "404 page not found" over the open connection, and the service worker passed it through. A 404 or 5xx answer to a navigation now gets the cached app, as a network failure does (`src/sw.ts`, `tests/e2e/offline.spec.ts`).
- **Touch pointerup at (0, 0) on the iPad (fixed).** Under remote automation, iPadOS 27 Safari reported a touch's `pointerup` at clientX/clientY 0,0 while `pointerdown` and the synthesized `click` had the real position; taps on menu buttons missed and double taps all fell in the left third. Taps now take their position from the matching `pointerdown` (`tapPoint` in `src/ui/touch.ts`). Whether real fingers do the same is unconfirmed; the fix holds either way.
- **Probe-dependent steps: none needed on the iPad.** It runs the AudioContext at 48 kHz, has worker `requestAnimationFrame` (p95 18.9 ms) and canvas `letterSpacing`, so no resampling, main-thread frame tick or letter-spacing fallback was built. It lacks canvas `filter`, so ASS blur takes the mask path (Task 13). Re-check on the iPhone when convenient.
- **Playwright reuses a running preview server on :4173 locally** (`reuseExistingServer`); stop a stale one after changing source.
- **WebKit on Linux CI runs no real-time playback tests.** On GitHub's GPU-less runners, Playwright's Linux WebKit missed a different set of timing windows on every run (frames presented, remote presses, pauses landing), even on a runner of its own. Tests that need real-time playback skip there (`LINUX_WEBKIT_REALTIME` in `tests/e2e/support.ts`); the landing, capability, folder-picking, layout and offline tests still run. They all run in WebKit on macOS, and real Safari is covered by the real-device test.
- **Linux CI checks little of MPEG-2 and VC-1 playback.** `tests/e2e/mpeg-vc1.spec.ts` runs in full on macOS (Chrome,
  Firefox, WebKit and the mobile Chrome emulation, every test passing), and that is where its deinterlacing and sync
  are checked. GitHub's Linux runners have no GPU, so WebGL draws in software there and the player makes interlaced
  pictures whole on the CPU (above), as it does on any machine whose WebGL draws in software; the tests that check the
  GPU deinterlacer's modes, its sync and VC-1 deinterlacing skip with that reason. What each browser checks on Linux CI:
  - Chrome and the mobile Chrome emulation: the progressive MPEG-2 playlist in sync (at CI's widened bounds), every
    interlaced MPEG-2 and VC-1 playlist drawing WASM pictures (made whole on the CPU), Deinterlacing Off, and the no-decoder case.
  - Firefox: the same, except that the progressive playlist's sync isn't checked (Firefox there has no running audio
    output, so there is no audio clock; the test still checks its pictures).
  - WebKit: the interlaced playlists drawing WASM pictures, Deinterlacing Off and the no-decoder case; the progressive
    sync test skips with the other real-time tests there (above).
  A GPU-less run simulated on a Mac (Chrome with `--disable-gpu`, and with SwiftShader forced) skipped the three
  deinterlacer tests with the software-renderer reason and passed the rest; its progressive sync measured 17 to 22 ms
  worst mean against the local 20 ms bound, as H.264 does there (16 ms), and within CI's 30 ms.

### Device probe results

Fill in from `probe.html` on each device.

| Device | Browser/OS | blob-slice-over-4gib | audio-sample-rate | audio-session | worker-raf | hevc | webgl2-float | canvas-filter | letter-spacing | fullscreen | webkitdirectory | relative-path |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| iPad (2026-10-17) | Safari 27.0.1 (iPadOS, desktop UA) | untested (no clip over 4 GiB handed over) | 48000 | present | rAF, p95 18.9 ms | Main and Main 10 (5d gate, 2026-10-18) | float and half-float | **missing** | works | yes | yes | paths kept |
| iPhone 17 Pro (2026-10-18, 5d gate, not the probe page; fullscreen 2026-11-24) | Safari 27.2 (iOS 27.2) | untested (disc server route) | untested | untested | untested | Main and Main 10 | untested | untested | untested | standard (element fullscreen works) | untested | untested |

## NAS server and title library (step 2)

- **The read-ahead cache fill fetches inlined files through the transport.** `RemoteSource.fillChunk`
  (`packages/engine/src/disc/remote-source.ts`) fetches each chunk through the transport even for a file the manifest
  inlines. Harmless for Seikō's NAS, which inlines only metadata (`server/src/manifest.ts`); a redundant fetch for a
  third-party manifest that inlines a clip. *Revisit if* a server inlines clips.

- **A drive mounted late is writable inside the container.** `read_only: true` in the compose file covers only the binds present when the container starts; a late `nofail` mount that appears through `rslave` propagation is not read-only. The server only ever writes `/data`, so nothing is written there, but the guarantee is by code, not by the mount.
- **An iPhone Home Screen web app has its own storage,** so it needs its own pairing (a pairing made in Safari does not carry over). Pairing links open in Safari, not in the installed app: type the code in the app instead.
- **TheDiscDB covers few releases.** About 7% of the library's folder discs are in it, and almost no Japanese releases, so most episode lists are guessed from playlist lengths (`titles/episodes.ts`). A disc with no playlist per episode gives the parts of its play-all (`2026-12-11-play-all-episodes-design.md`). A season whose guess doesn't add up (the total isn't the season's episode count, or a disc can't be ordered) shows its discs only, with no Episodes tab.
- **Episodes inside one play-all share one place.** A place is kept per playlist, so starting a later episode of a disc directly drops the place in an earlier one, the finished mark comes at the play-all's end (Up next appears after a disc's last episode), and a Continue watching card's Start from beginning starts the playlist. *Revisit if* people watch such discs out of order: a place per episode needs a second place key through the saver, the outbox and the NAS store.
- **The first matching run takes hours.** AniList's rate limit (30 requests a minute) paces the first pass over a library of about 2,300 discs. The service checkpoints as it goes and resumes after a restart, and the catalogue is served meanwhile.
- **The lookup limits are per device and kept in memory.** They reset when the server restarts.
- **Residual matching risks, accepted after review and covered by the owner's spot-check:** an animated series that is not on AniList but shares its base name with an entry that is, with enough seasons for the season number to fit, can be filed under the wrong entry; and a box set whose box 1 is missing its last disc can have its later discs placed one slot off. *Revisit if* the spot-check finds either.
- **Playwright 1.64's `setInputFiles` race.** Passing a folder to `setInputFiles` or `FileChooser.setFiles` can miss the input's event in Firefox and hang; `setFolder()` in `tests/e2e/support.ts` works around it. *Revisit when* Playwright 1.65 is adopted (drop the helper if it is fixed there).
- **Local Network Access (spike, 2026-10-17; `docs/superpowers/specs/2026-10-17-nas-lna-results.md`).** The tailnet address counts as private, so browsers apply local-network checks. Chrome 155 and Firefox 158 ask once per origin and hold the first fetch until it is answered (Chrome was still pending after 70 s, Firefox waits up to 300 s); a Block looks like an unreachable server (`TypeError`), and headless Chrome is denied at once unless `grantPermissions(['local-network-access'])` is given. Safari 26.6.2 on the Mac and Safari on the iPad show no prompt. Remote reads run in the module worker (`transport: 'worker'`): the worker's own request raises the prompt. How long a grant lasts across sessions wasn't measured, and the iPhone wasn't measured (safaridriver couldn't connect).
- **The local-network prompt can send a device on the LAN to WebRTC (deliberate).** For a pairing that knows its NAS's WebRTC id, the route choice (`src/ui/nas/route-choice.ts`) gives HTTPS 2 s to answer `GET health` before it picks WebRTC. Chrome and Firefox hold that request behind their Local Network Access prompt (see above), so a device whose prompt is still open after 2 s connects over WebRTC, across the LAN, and keeps that route until the page is reloaded or the connection breaks. That costs a WebRTC setup, not a failure, and the HTTPS-first 2 s rule is the plan's. Pairings stored before WebRTC have no id until their first `me` gives it (`nasId`, stored on the pairing); until then they keep step 2's 20 s first-request wait. *Revisit if* devices on the LAN end up on WebRTC often (for example, wait for the prompt's answer before choosing).

- **The WebRTC route has been measured across continents only through a VPN.** On 2026-10-19 (the step 3 spec's status line) an iPhone on mobile data paired and played over WebRTC (18 Mbps at pre-flight), and through a VPN exit in Tokyo a Mac on home internet measured 17 Mbps at a 222 ms round trip, while the iPhone on mobile data through the same VPN got 2 Mbps, the limit of that path rather than the route. No friend abroad has played from the NAS yet. *Revisit when* one does: record their throughput and start-up there.
- **The relay's usage is an estimate.** The NAS counts bytes per ICE pair from werift and classifies relayed pairs by the device's relay candidates, so the monthly allowance can differ from what Cloudflare bills. TURN credentials the Worker mints stay usable for an hour outside a session, and the NAS never sees that use. The allowance is a guard, not a bill.
- **Deploy the Worker and the site first, then the NAS (deploy order).** CI deploys the Worker and the site together from main; the NAS is deployed by hand (`npm run server:deploy`), and self-hosters pull the published image. The Worker and site go first, in either order between them, then the NAS: a newer Worker accepts signalling tickets and code hashes and still counts a bare connection in its shared window, a newer app sends them with offer proofs that an older NAS ignores, and a newer NAS refuses every offer without a proof, which an older app never sends. A self-hoster with a Worker of their own updates it before the NAS image; an older Worker with a newer NAS still works, counting every attempt in its old 100-a-minute pool. Run the NAS deploy soon after CI has deployed the Worker; the gap is the minutes between the two. The `beta` site deploys from its own branch, so rebase `beta` onto main before the NAS deploy, or pages on beta, which send no offer proof, get `unauthorized` over WebRTC. The same order held when the Worker first answered `routes.webrtc`: a NAS on the release before it kept no signalling socket, so a device that picked WebRTC got `nas-offline`.
- **A removed device keeps its signalling attempts until its ticket expires.** A paired device's signalling ticket (signed by the NAS, valid 90 days) buys it 10 connection attempts a minute at the rendezvous Worker, and nothing revokes it there when the owner removes the device. The NAS still checks each offer's device signature against its own device list, so the removed device gets a socket but never an answer, and learns nothing about where the NAS is. *Revisit if* a removed device's attempts become a nuisance (for example, register revocations with the Worker).
- **A device without a ticket connects through the shared window, which a flood can still fill.** A device paired before signalling tickets, or one unused for 90 days, has no valid ticket, so its first connection counts in the window every unproven connection to its NAS shares (30 a minute, plus 10 a minute per address). Once connected it asks `GET me` and holds a ticket from then on, but while someone with many addresses keeps that window full, that first connection gets 429. A device pairing with a code shows the code's hash instead, which has an allowance of its own. *Revisit if* it happens (for example, let the NAS hand tickets out over HTTPS ahead of need).
- **An app page loaded before the signalling change gets `unauthorized` from a NAS that has it.** Such a page sends offers with no proof, and the NAS answers every one of them `unauthorized`, so the page can't connect over WebRTC until it is reloaded. The service worker's network-first navigation makes the next page load the new app.
- **The server image grew from 82 MB to about 730 MB unpacked for the quality levels' ffmpeg.** It installs Debian 13's own `ffmpeg` (7.1, built with oneVPL), `intel-media-va-driver-non-free` (the iHD driver) and `libmfx-gen1.2` (the oneVPL GPU runtime), which the NAS's N150 (Alder Lake-N) needs for Quick Sync; `ffmpeg` pulls in about 500 MB of libraries, most of them (SDL, PulseAudio, X11, codecs the levels never use) for `libavdevice` and features the server doesn't touch. Until 2026-10-27 the image used jellyfin-ffmpeg7 instead, because Debian 12's ffmpeg (5.1, legacy Media SDK) can't drive that GPU; that build linked libfdk-aac, whose licence the FSF considers GPL-incompatible, so the published image would not have been redistributable. Debian's build links no non-free codec. On the NAS GPU it passed the encoder self-tests and every level pipeline (scaling, HEVC 10-bit, MPEG-2 deinterlacing, HDR passthrough and tonemapping to SDR, software decode with upload), its tonemapped pixels match jellyfin-ffmpeg's within 0.6% mean luma, and its QSV filters move PTS exactly as jellyfin-ffmpeg's did. Since 2026-12-16 the image leaves out the graphics chain those libraries drag in and never load (Mesa's Gallium, LLVM and Z3, about 195 MB) and Node's npm, corepack and headers, which brings it to about 530 MB unpacked, and CI keeps its layers in a cache so an update downloads only what changed (spec `2026-12-16-slimmer-server-image-design.md`). A slimmer ffmpeg (a build of our own with only what the levels use) would cut it to about 300 MB; not done.
- **Continuity-counter jumps on level streams are expected noise in the `continuityErrors` telemetry.** A level keeps an audio track's core (`server/src/levels/audio-core.ts`): the counters of a kept PES run on from its source packets, so where TrueHD's MLP units or a dropped DTS-HD extension sat between two kept PES, the counter jumps at the next PES start. Every Blu-ray audio PES declares its length, so the demuxer has already handed the PES over before the jump and loses nothing, but it counts the jump in `continuityErrors`. The re-encoded video's counters don't jump: each interval's video takes a multiple of 16 packets (`server/src/levels/remux.ts`), so they run on from one interval to the next. *Revisit if* the telemetry is used to judge a level's stream (renumber the kept PIDs' counters per interval, or ignore jumps at a unit start).
- **Quality levels: a forced keyframe misses its EP entry if a build's PTS rounding comes within about a tick of a whole frame.** ffmpeg 7.1's QSV filters (`scale_qsv`, `vpp_qsv`; Debian's build and Jellyfin's alike) round every frame's PTS down to their frame-rate grid counted from 0 (a 23.976 frame at 378 000 000 becomes 377 998 871), which no ffmpeg option undoes; software decoding or encoding on either side of them keeps the PTS, and so do other builds. The encoder (`server/src/levels/encoder.ts`) gives every encoded frame back its source frame's PTS (the smallest source PTS at or after it, from the bytes it pipes to ffmpeg), so the levels stay on the source clock. ffmpeg also forces keyframes on the rounded PTS, so each EP entry's keyframe is forced one microsecond after its exact frame PTS less the clip's shortest frame time (the scan probe's, at most the CLPI rate's). That lands on the entry's frame unless the rounding takes off nearly a whole frame: source PTS are whole 90 kHz ticks against a 3753.75-tick grid at 23.976, so the band where it misses is about 1 to 1.5 ticks (11 to 17 µs) wide, and a clip whose PTS origin is a whole number of 23.976 frames from 0 (an origin derived from a timecode) is certain to land in it. 29.97 sources and deinterlaced 1080i (a whole-tick grid of 3003) are immune. Such a run gets its keyframe a frame late and fails loudly ("doesn't start with an IDR") rather than serve a wrong stream. *Revisit if* a run fails that way on a real disc: scale such clips in software, or `hwdownload` before scaling, so the QSV filters never round the PTS.
- **Quality levels: a level's EP entries are at least 2 s apart, and an overflowing interval loses subtitles.** The plan merges EP intervals under 2 s (`MIN_INTERVAL_45` in `server/src/levels/levels.ts`), so a seek at a level lands up to 2 s before where it would on the original, and keyframes are forced only at the kept entries. A merged-away entry that was an angle change point (multi-angle clips) is gone from the level too; a seamless angle change at a level waits for the next kept one, or becomes a re-read when that is more than 5 s ahead. When an interval's kept packets still don't fit its budget with its video at the floor rate, the re-mux drops whole PES from it, PG streams first from the highest stream number and IG (menus) only once every PG stream is gone (`shedGraphics`; PG drops logged once per clip, IG drops every time), then tries 250 kbps; an interval that fits at no rate answers 500 (remembered until a restart); on 12 sampled discs no interval needed the drop. *Revisit if* the log shows it on real viewings (raise `PG_EXTRA_BPS` or `GRAPHICS_BURST_BYTES`), or seeks at a level feel coarse.
- **Quality levels: VC-1 is decoded in software on the NAS.** jellyfin-ffmpeg 7.1's `vc1_qsv` decoder dropped frames (not measured again with Debian's ffmpeg, which the image uses since 2026-10-27) (140 of 144 in a 6 s run of a progressive 23.976 disc, the first I-frame among them), so a run never reached its next interval. The encoder (`server/src/levels/encoder.ts`) decodes VC-1 with ffmpeg's `vc1`, uploads the frames (`format=nv12,hwupload`) to the QSV scaler and encoder, and runs that ffmpeg at nice 10 so the decode yields the N150's four cores to the server. Measured on the NAS: 2.5 to 2.9× real time per viewing at 1080p, about 1.35 cores while it runs (QSV decode was 9.4×). Two VC-1 viewings at once at Phone kept ahead (3.5× and 4.3×); three or more may fall behind. *Revisit if* a jellyfin-ffmpeg update fixes `vc1_qsv` (the decode test in `encoder.test.ts` names the decoder), or VC-1 viewings stall under load.
- **Safari can't say a connection is metered, so an iPhone on mobile data loads every poster over HTTPS.** The library loads posters on screen first, then within two screens of scrolling, then the rest (`src/ui/nas/load-queue.ts`); the rest only over HTTPS on a connection the browser doesn't report as Data Saver, cellular or 3G and below (`poster-reach.ts`). Only Chrome reports the connection, so Safari on mobile data, reaching the NAS over HTTPS through Tailscale, loads them all (about 75–140 KB each). Over WebRTC or the relay posters always wait until they come within scroll range.
- **The gojūon bar reads kanji titles through their romaji.** A title's reading is its kana native name, else its AniList romaji read as kana (`src/ui/nas/title-index.ts`); a romaji with English words in it, or a reading that differs from the romaji, sorts a little off within its row, and a title with no kana and no romaji (most TMDB titles) goes to 他.
- **On iOS 27.2 beta a finger on the alphabet bars sends the tap's click but not its pointer pick, so dragging along a bar doesn't scroll through the keys there.** The bars jump on `pointerdown` and follow a drag with pointer capture (`src/ui/nas/AlphabetRail.tsx`); on an iPhone 17 Pro on iOS 27.2 beta a tap did nothing until each key also jumped on its click (when no pointer pick came in the last 700 ms). The iOS 26 Simulator gets the pointer events, after scripted and finger scrolls alike. `?touchlog=1` shows what a phone delivers. Taps work everywhere; the drag needs a later iOS build to be checked again.
- **Resume of an HDMV title is exact only for places that hold the program's position** (spec `docs/superpowers/specs/2026-12-02-exact-hdmv-resume-design.md`). A place saved while an HDMV title's program runs holds the registers (PSRs and GPRs) and where the program was parked: the object and command that started the playlist, the object a RESUME goes back to, the state of its random numbers and its navigation timer. A resume puts all of that back (`Navigator.resumeTitle`, `HdmvVm.restore`), so the end of the playlist and a menu call run as they would have. What stays approximate: a place saved before positions were kept, or whose position no longer fits the disc, is matched by a search instead: the first PLAY_PL of the playlist (named outright, or through a register the object loads with its number just before, as authoring tools write it) in the title's movie object or in the objects its JUMP_OBJECT and CALL_OBJECT commands lead to (conditions not evaluated, jumps to other titles not followed), so a disc that reaches the playlist by two paths may continue on the other one, and the object a RESUME would go back to is not known. The pop-up menu always comes back closed, and a menu that stays on screen during the playlist comes back with its buttons in their default state. When neither the position nor the search finds the playlist under the place's title, the other titles are searched as for a playlist opened directly (`Navigator.launchPlaylist`, on the place's registers): the first whose program plays it is parked behind it, launched, so the menus work and the next place holds a position (a place saved during direct playback names the title it was resumed under, which need not be the one that plays the playlist; before 2026-12-04 such a place resumed directly every time). When no title's program plays it, it plays directly with no program running; the place's registers are held meanwhile (saved places keep them), and Top Menu or a title starts the program on them. BD-J discs resume directly at the playlist, with BD-J off.
- **A playlist opened directly on an HDMV disc plays with a title's program parked behind it, on default variables** (spec `docs/superpowers/specs/2026-12-02-program-behind-library-playback-design.md`). An episode chosen in the library, a play link, Start from beginning for an episode and the resume of a place saved with no program all open the disc at a playlist with no title. The player then looks for the first title, in index order and then First Play (never the Top Menu, never a BD-J title), whose movie object or the objects it jumps to and calls play that playlist (`Navigator.launchPlaylist`, the same search a resume uses), parks the VM at that command on fresh registers that take the audio and subtitle in use (the angle register starts at 1, as for any playlist a program opens), and plays the playlist. Top Menu and the pop-up menu then work as under the title, and the menu's RESUME returns to the playlist. Until something is chosen in a menu the playlist stays *launched*: its end is the player's (`ended`, so Up next shows) and no user operation is masked; a title or playlist the program or the viewer starts hands both to the disc for as long as the disc is open, also when the menu's choice is the same episode, and so does a second menu call made while the menu runs. A pop-up button that calls the Top Menu (CALL_TITLE 0) counts as a menu call, and a still on the playlist's last play item is skipped while it is launched. A saved place remembers the state (`ProgramPosition.launched`); a NAS or player from before it ignores the mark, and the resume then ends as the disc's program decides. What it does not do: First Play and the menu never ran, so the disc's variables are at their defaults and a menu that shows earlier state (a continue entry, watched marks) shows it fresh; a playlist no title names outright, through a register its object loads just before the PLAY_PL (`Navigator.loadedBefore`, since 2026-12-04: before it every `MOVE r, #n; PLAY_PL r` disc played with no program) or through its jumps (a PLAY_PL that reads a register the menu sets) plays with no program as before, and Top Menu then starts the menu fresh; a Top Menu call whose program ends with nothing playing, on a navigator whose First Play never ran, runs First Play (`NavigatorDeps.menuFallback`, off under `navigation: 'libbluray'`): a disc whose menu needs variables only First Play sets otherwise stopped the film and showed nothing, and the place saved in that state (the stopped playlist with the dead program's registers) made every later resume play directly; BD-J discs, DVDs and a playlist picked in the player's own list are unchanged; with two titles that play the playlist the first is used, and since the registers are fresh a `PLAY_PL` that reads a register holding 0 matches playlist 00000. A menu whose program plays another playlist by JUMP_OBJECT and later RESUMEs goes back to the launched playlist as launched. A pop-up menu carried in the episode's own stream is read from where playback starts, as after any seek: one whose only display set is at the start of the clip (the `disc-menu` fixture's) is not there when the episode opens part-way, until playback passes a display set again; a preloaded (sub-path) pop-up is always there. *Revisit if* a disc's menu misbehaves without First Play's variables, or picks the wrong title.
- **Subtitle store: an episode upload whose season id changed is listed to owners as not attached, though viewers still get it.** An episode attachment names a season id as well as the disc key and playlist it resolved to. If a rescan or an owner's change gives the season a new id, the NAS still marks the upload `attached` (its disc and playlist resolve, so it stays in the player's Subtitles menu for everyone), but it matches no season screen; the owner's title screens (`ownerListing` in `src/ui/nas/subtitle-model.ts`) list it under "Not attached" on each of the title's screens, marked so that Edit attaches it again. It isn't re-attached by guessing, and the episode language tags leave it out.
- **Quality levels: "phone" in the auto rule is a size, not a device type.** It means the constrained memory profile or a screen whose shorter side is under 600 CSS px (phones are 320-440; 1280x800 and 1440x900 laptops are not phones).
- **Quality levels: the levels request waits up to 10 s,** then the pre-flight offers Original only. For an MPEG-2 or VC-1 disc it starts after the decode speed probe, which can wait up to 10 s before it (see above).
- **Quality levels: the play route is pushed when the disc opens, not at the click.** At a level the pre-flight first fetches the level's manifest; a busy refusal then leaves the address bar where it was. Original opens push it after the session round trip, just before the open.

- **Music shelf: a folder scan over 5 MB is skipped.** `titles/folder-cover.ts` takes no image over 5 MB and the NAS resizes nothing, so a release whose only scan is larger shows the Cover Art Archive or Discogs image, else the ♪ tile. *Revisit if* many releases fall back to ♪ for this reason.
- **Music shelf: MusicBrainz knew about two thirds of the library's music by catalogue number** (43 of 67 when designed). The rest are named from their folders (grouped by artist name, kind from the folder hint) and the owner can set an artist by hand. Discogs (with `DISCOGS_TOKEN`) fills some of the gap. *Revisit if* the shelf has many name-only artists the owner has to fix.
- **Music shelf: a rejected match lasts until the owner undoes it.** "Not this release" stores `rejectMatch` for the disc's group, so a later, better MusicBrainz or Discogs entry is never tried for it, and a rename keeps it. *Revisit if* owners reject matches they would want retried.
- **Music shelf: a concert's name shows on its artist-page card, the release title elsewhere.** Recently added and the title page use the release title (`displayName`); the artist card shows `concertName` for a concert. Search finds a release by either. *Revisit if* the two names confuse.
- **Music shelf: the browser's (or the system's) Back from a pre-flight opened on an artist page returns to the shelf,** not the artist page. The pre-flight's own Cancel returns to the artist page. *Revisit if* it annoys on a long grid.
- **Music shelf: moving an artist's last release away returns to the shelf.** Set artist and Not this release leave the artist page open (`ArtistPage` only closes the form and refreshes), but when the moved or rejected release was the artist's last one its group no longer exists, and `MusicScreen` calls `onArtistGone`, which goes back to the shelf. *Revisit if* owners expect to land on the release's new artist.

- **Fansubs: alignment reads sampled stretches of the audio,** so a cut between two sampled stretches can be missed.
- **Fansubs: with real fansub timing (lead-in and lead-out), split alignment rarely fires,** so an episode with a cut usually comes out "couldn't line up · set by hand".
- **Fansubs: font packs are fetched through `animetosho.net/download/`,** which its robots.txt asks crawlers to avoid. The owner approved fetching each pack once, paced and cached.
- **Fansubs: Anime Tosho skips most torrents over 25 GB and never mirrors private trackers,** so many of SeaDex's best Blu-ray batches have nothing there. When the best release isn't on Anime Tosho, the NAS falls back to the WEB release SeaDex lists for the title (the streaming-service release fansubbers often start from), then to SeaDex's other releases; the WEB release is usually there.
- **Fansubs: both services are volunteer-run.** animetosho.org stopped in May 2026 and .net is its successor. The base URLs are settings (`SEADEX_URL`, `TOSHO_FEED_URL`, `TOSHO_URL`). *Revisit if* either moves again.
- **Fansubs: resuming after the NAS dropped a viewer's Anime Tosho pick is bounded by 15 s,** while rebuilding it (fetch and line up) can take longer. The first resume may say it couldn't load the subtitle; the next works.
- **Fansubs: the `mobile-chromium` Playwright project doesn't run `tests/e2e/nas.spec.ts`,** so the player search's phone layout was checked by hand once.
- **Local fonts (`queryLocalFonts`) were dropped** by the owner's choice (the API is Chrome and Edge only); fonts come from Anime Tosho, the subtitle store, or are added by hand. A family none of those supply is still drawn with the device's installed font of that name, through CSS `local()`, which every supported browser has (see ASS subtitles).

- **Season parts: an incomplete chain is labelled by place.** Parts and renumbering apply only to an AniList series whose every season got its number from the chain walk. A series with a missing middle entry, a provisional series (a prequel not loaded yet), a fork (two members in one place, or more than one TV prequel) or any plain `#s{n}` season from an owner choice (a season number no loaded member has) shows `Season <place>` with no parts in the disc library, the Encodes library, `anilist-place`, `anilist-seasons` and `season-links` alike (one rule, `labelledChain` in `packages/titles/src/season-labels.ts`), so a split season there shows as two seasons and a gap in the numbers is possible, as before. The owner's season links do nothing there, so `season-links` leaves such a series out and the series screen offers no row menu (`SeasonDetail.joins` is null). Shifting numbers from a partly known chain could put a later season under the wrong number. The label follows when the chain completes or the plain season's disc is filed elsewhere. *Revisit if* owners find many such series.
- **Season parts: the mapping list is community data.** Without a copy (first start offline) or without `ANIME_LISTS_URL` nothing groups on its own, and the part-marker list is short on purpose (a marker only votes with the mapping). A grouping the signals get wrong is fixed by the owner's setting. *Revisit if* the Season parts conflict list shows wordings the marker list misses.
- **Spin-offs: a fork branch can be shown but not filed by season number.** When a series splits, a branch of a fork (two entries after the same prequel, or one entry with two TV prequels) can show as a season of its title, but it has no place of its own in AniList's chain, or shares one with its sibling, so an owner's choice and the NAS's place answer can't name it. Discs reach such a branch only through matches by entry. Giving seasons a second way to be addressed would break "stored numbers keep their meaning". *Revisit if* owners find discs that can't be filed to a branch.
- **Spin-offs: Undelete for fansub tracks deleted before a split stays on the original title.** Fansub state is kept per title id, and the title that keeps the old id keeps it. Tracks deleted before a split stay deleted (the check looks at every title), and Undelete for them is on the original title's screen, not the split-off title's. The split-off title starts with no fansub state, so Find fansubs runs fresh for it. The other way round, tracks deleted on a split-off title while the split was in effect stay deleted after the split is undone (Same show), and can be undeleted again only if the split returns, since their state is kept under the split-off title's id, which no screen shows once the titles are joined. *Revisit if* owners ask for Undelete on both.
- **Spin-offs: which title keeps the old id can change once a missing air date loads.** The part with the earliest-aired member keeps the old title id. While an entry's start date hasn't loaded, the choice goes on what is known, so a later load can move the old id to the other title, and its links, progress and fansub state with it. *Revisit if* it shows up in practice.
- **Spin-offs: a plain season number from an owner choice shows its raw number on the title that keeps the old id.** A choice whose number no member has (a plain `#s<n>` season) lands in the title that keeps the old id and shows `Season <place>` as before, with season parts off for that title. A split-off title counts its own seasons from 1, so the two numbers can differ for the same entry.

- **Joins made by hand: what is left open** (review of 2026-12-11).
  - A hand join and an automatic join that both name the same later title can't both hold: keys apply in sorted order and the second is dropped, so a hand join can go inert (still listed as "Joined by you") when AniList or TMDB later links that title elsewhere. *Revisit if* an owner sees a listed join that isn't shown.
  - **Separate shows** on a title of three or more parts undoes the first join, not the last one made; a hand join is taken apart with **Undo** under Joined shows in NAS settings, which the panel says.
  - `manualJoinKey` checks the roots over every held entry (encodes included) while the title's series comes from the catalogue; where an encode chain holds an earlier season the catalogue lacks, a valid pair is refused with the general message.
  - The rule that a full-length ONA counts as TV changed some title ids for existing libraries (an ONA that was a single title is now a season of a series): a display name, a hidden mark or a place keyed by the old id follows only where the old id still answers through an alias. Not traced end to end.
- **Series joins: ONA-only franchises stay separate titles.** *Resolved 2026-12-10:* an ONA of two or more episodes of 15 minutes or longer counts as TV (`seriesFormat` in `packages/titles/src/sources.ts`), so a season released on the web is a season of its series. A short or single-episode ONA is still a single title. A relation to an ONA the NAS has not loaded keeps its old format until AniList is asked again.
- **A later title with a spin-off split from it keeps counting from Season 1.** A title that AniList starts after the show's Season 1 is numbered as the show numbers it (Season 2 onwards, from the TMDB season of its first season), except when any link in its AniList series is split as a spin-off. The rule is kept simple on purpose: a split raw series isn't shifted at all, so the part that stays the show (not only the split-off spin-off) still counts from Season 1. *Revisit if* the owner meets one: shift the part that keeps the series id from its own first member's TMDB season. A joined title is shifted from its first member only, which is the earlier show's.
- **Series joins: a collision is only ever suggested.** When a disc's filed number means something different after a join and the disc's episodes fit the joined reading but not the stored one (or the evidence is ambiguous), the NAS never moves the disc by itself. It is listed under Re-filed discs, with **Move it** only when exactly one place fits.
- **Series joins: the season row menu covers only a title's first join.** "Not the same show as the season before" is offered for the first join of a title; a title joined more than once is separated from NAS settings' Joined shows list.
- **Series joins: the next season is fetched only when something already reaches it.** The server walks up to three PREQUEL hops back from every held series root (a filed disc's, a match's, an encode's) to find the film or special between seasons, and, for a series the owner filed a plain season of (a number none of its members has), up to three SEQUEL hops forward from its last season to the next TV entry, fetching nothing past the hops when they reach more than one. A later season that no disc, match, encode or plain-season choice reaches is never fetched, so a join to it isn't found or listed; and the season fetched for a plain season isn't followed further, so its own sequels wait until something else holds them. *Revisit if* a real show is missed this way.
- **Series joins: after "Separate shows", the owner's fansub edits made while joined stay with the earlier show.** Fansub state (marks, edited season lines, deleted tracks) is kept per title id, and while two shows are joined the joined title has the earlier show's id. Once the owner sets **Separate shows**, what was saved there for the later show's seasons doesn't show on the later show's screen, and Undelete there misses tracks deleted while joined. Viewers keep their subtitles, since attachments name raw seasons and episodes. *Revisit if* owners separate joined shows after editing their fansubs.

## DVD-Video

- **No CSS: only decrypted rips play.** The player reads `VIDEO_TS` folders and DVD images as they are and never
  removes Content Scramble System protection, as it never removes AACS from a Blu-ray. An encrypted disc's VOBs read
  as garbage. *Revisit if* never; it would need legal review first, as AACS would.
- **DVDs play at Original only on the NAS.** MPEG-2 at DVD sizes decodes in every supported browser through the WASM
  decoder, so the NAS offers no re-encoded levels for a DVD (`levels` lists `original` alone, available with
  `mpeg2=1`, else `unplayable`), and a device whose decoder is too slow has no lower level to fall back to.
  *Revisit if* a device that matters can't keep up with a DVD.
- **The encoder doesn't take DVDs.** `seikou-encode` reads Blu-ray playlists only; a DVD can't be cut into episodes
  or sent to the Encodes library, and the encoder app leaves the NAS's DVDs out of its library and of By show, so a
  DVD filed under a show never holds back its season's Queue. *Revisit if* the owner wants the DVD series encoded (the
  roadmap's next DVD item).
- **Only the first angle plays.** A multi-angle title plays its first angle's cells; the angle UO and SPRM 3 don't
  switch anything. The owner's library has no multi-angle DVD. *Revisit if* one turns up.
- **Resolved: MP2 (MPEG audio) tracks didn't play (2026-12-03).** `audio.wasm` now has FFmpeg's `mp2` decoder (Video
  CDs need it), the framer cuts MPEG-1 Layer II frames, and a DVD's MPEG audio track plays like its others. An MPEG-2
  multichannel track plays its two front channels (the MPEG-1 part); the extension's channels are not decoded. None
  of the owner's DVDs has either, so only the synthetic disc has been heard.
- **Parental checks, button groups after the first, and button highlight times aren't handled.** The VM keeps
  the parental level (SPRM 13) off, its default, and grants every temporary level a disc asks for, so no title is
  blocked; a PCI's buttons are taken from its first button group only (a disc with groups for widescreen, letterbox
  and pan-scan shows the first one's buttons whatever the picture); a button's highlight start and end times are
  ignored, so a highlight shows for the whole VOBU. *Revisit if* a disc's menu looks wrong for one of these.
- **The VM's compare forms in command types 5 and 6 are checked against the public command table only.** Their
  compare reads CR1 against CR2 as the table's columns and steps say (not the set register, as the mnemonic text
  could be read); there is no oracle for them, unlike the other command groups, which were checked against
  dvdauthor-compiled commands. A disc that uses them could branch wrongly. *Revisit if* a real disc misbehaves in its
  menus: check those commands on it.
- **The menu fallback watches only the start.** A DVD falls back to its title list when its program fails, when
  nothing has played (the clock never moved and no still was held) within 10 s of visible wall time from the start,
  or when it goes through 64 program chains in a row without playing anything. Once anything plays, the deadline is
  met for good: a disc that plays trailers or a title first counts as working, and a menu that stops working later
  (a still that never ends with no buttons) is not caught. Time while the page is hidden doesn't count, so a slow NAS
  read with the page in the background doesn't trip it, and neither does time the player waits for the disc's bytes, up to
  60 s of visible time (a NAS read that never answers then falls back too). *Revisit if* a disc gets stuck after it has started playing.
- **A PGC's end is noticed when the next PGC starts.** In a title playlist that holds several PGCs, post commands run
  when presentation moves into the next PGC's cell, and a cell command when the next cell starts, not before. This is
  right for the fixture and typical discs, not cell-exact. *Revisit if* a disc's cell or post commands act late in a
  visible way.
- **After a seek forward, a subpicture never read waits for the next one.** Decoded subpictures are kept by playlist
  time (up to 64) and shown again after a seek, but one that started before the VOBU a seek lands in and was never
  read stays off until the next unit, as Blu-ray PG behaves. Reading from the cell start instead could mean minutes
  of data. *Revisit if* viewers miss lines after seeking.
- **The DVD title search holds at most 99 titles.** The format's title table has 99 entries, so a disc lists at most
  99 titles; a survey count of "181 titles" on one disc counted programs, not titles. *Revisit if* a disc shows
  fewer titles than it should.
- **Fansubs and Anime Tosho search don't work for DVD titles yet.** The fansub routes and service take Blu-ray
  playlist ids (five digits) and read BDMV playlists, so a DVD has no playlists for them. *Revisit if* the owner wants
  fansubs on the DVD series (on the roadmap).
- **An older NAS refuses DVD places.** A place saved with mode `dvd` answers 400 from a NAS from before DVD support,
  and the app drops it. This only happens with a new app on an old NAS, which serves no DVDs anyway (a local DVD's
  place stays on the device). *Revisit if* never; updating the NAS fixes it.
- **A `VIDEO_TS` directly in a folder that also holds other discs lists that folder twice.** The scan keeps walking past
  a `VIDEO_TS` so Blu-rays beside it aren't lost, so the folder shows as a DVD and as a folder, and the DVD can't count
  as a box's bonus disc there. None of the owner's DVDs is laid out so (checked 2026-12-01). *Revisit if* one is.
- **A bonus DVD files as an extra only beside a Blu-ray set of one title.** A DVD the matcher can't file by itself is
  filed as a title's extras only when its folder, at least two levels below a root, directly holds Blu-ray disc
  folders that are all filed under that one title; any other bonus DVD goes to Unsorted for the owner to file. The
  rule is narrow on purpose, so a category folder or a shelf of different films never pulls a DVD under the wrong
  title. *Revisit if* the owner's Unsorted fills with bonus DVDs that sit one level deeper than their box.

## HD DVD (first stage)

- **The disc's menus are not run.** An HD DVD's menus are applications (`ADV_OBJ/*.aca`: markup and ECMAScript). The
  player lists the playlist's titles under the disc's names instead, with the `hddvd-menu` notice, and plays the one
  picked; the first-play title, what a title does when it ends (`onEnd`), and anything an application switches on
  (picture-in-picture video, secondary audio, a subtitle the menu would pick) are left out. *Revisit with* the
  roadmap's stage two.
- **No AACS: only decrypted copies play**, as with Blu-rays. *Revisit if* never.
- **Standard content discs are refused.** An `HVDVD_TS` with no `ADV_OBJ` playlist (DVD-style navigation) answers
  `hddvd-standard` locally and is not listed by the NAS. Neither of the owner's discs is one. *Revisit if* one turns
  up.
- **Original only on the NAS, to every client.** The levels route lists `original` alone and always available: the
  NAS reads only the playlist, which doesn't name the main title's codec, so a device with no MPEG-2/VC-1 decoder is
  offered a VC-1 disc and plays it without a picture (the `no-picture` notice). *Revisit if* levels are built for
  HD DVD (the level code would need an EVO reader on the server).
- **A site older than the NAS can show an empty title.** The server leaves HD DVDs out of every answer to a client
  that doesn't announce `formats=hddvd`, by dropping the entries that name one; a title or season whose only discs
  are HD DVDs still appears to that client, with no discs in it. *Revisit if* it confuses anyone: the fix is a
  title-level filter in `server/src/hidden-formats.ts`.
- **The encoder and fansubs don't take HD DVDs.** The encoder app is never shown them; fansubs are found for Blu-ray
  discs only. *Revisit if* the owner wants either.
- **Interlaced video is not deinterlaced, and audio tracks carry no channel label.** The playlist gives no scan
  type, frame rate or channel count, and stage one doesn't read them back from the streams into the track list.
  Both of the owner's discs are progressive film. *Revisit with* the roadmap's "what stage one leaves".
- **Audio other than Dolby Digital and Dolby Digital Plus is untried.** TrueHD and DTS streams are found by FFmpeg's
  stream ids, assuming the DVD convention for the stream number, and no disc here has one; DTS-HD, LPCM and MPEG
  audio are listed but not played. *Revisit if* a disc has one.
- **H.264 without access unit delimiters shows no picture.** The splitter cuts at delimiters, which the one H.264
  disc measured carries. *Revisit if* a disc lacks them (split at first slices).
- **The first frames after a seek to a unit's start are not shown** when the unit opens with pictures that lean on
  the unit before (an open group): the read starts at the unit the time map names, as a Blu-ray seek does.
- **Subtitles are placed in the playlist's aperture and read as BT.709.** Disc A's captions (white and grey) fit;
  a disc whose subtitle coordinates use another size would show them misplaced, and the colour matrix is unproven.
- **What the format notes still mark unknown** is listed in `packages/hddvd/FORMAT.md` (bits of the time map's
  entries, the title tick on a disc that is not NTSC-rate). Two discs were measured; an image of a real disc was
  not, only one built for the tests.
- **What was checked on real discs** (`tests/local/hddvd.test.ts`, 2026-12-03, two discs read over the network): A
  (VC-1, a 180.6 min main title in two clips, 10 titles) and B (H.264, 143.5 min in two clips, 13 titles) open with
  no warnings and every time map gives its stream file's size; each main title reads from its start, the middle of
  each clip and across the join with a picture at least every 130 ms and no gap in the sound (A's pictures decoded
  by the WASM decoder); all six Dolby Digital Plus tracks decode with no failed frame; the captions read from ten
  subtitle tracks all decode (two of B's tracks had none in the three minutes read); twenty seeks on each start at
  the unit holding the asked time, at most 0.54 s before it. Neither disc has been watched in a browser by the
  owner yet.
- **A playlist whose time base is not `60fps` is refused** as damaged: the time map's units and the title tick were
  measured on NTSC-rate discs only, so a 50 Hz disc's times would be guesses. A title with a time that can't be read
  is left out (with a warning in the disc's `warnings`), the others play. *Revisit if* a 50 Hz disc turns up.
- **Two HD DVDs with the same stream files share a key.** The disc key is the names and sizes of `HVDVD_TS/*.EVO`
  and `*.MAP`; the playlist doesn't count.

## Video CD and Super Video CD (first stage)

- **The disc's menus are not run.** Playback control (`PSD.VCD`, on Video CD 2.0 and Super Video CD) is the disc's
  own play lists and selection menus. The player lists the tracks instead, with the `vcd-menu` notice when the disc
  has playback control, and plays one track into the next. No disc with playback control has been seen, so its
  presence is told from the file being there. *Revisit with* the roadmap's stage two.
- **A Super Video CD's chapters, search index and subtitles are not read**, and no Super Video CD has been measured:
  what is read of one is what it shares with a Video CD (the image, the file system, MPEG-2 packs in `MPEG2`
  tracks), and the test image is built on the assumption that its tracks are not constant rate, so a time is found
  from the pack clocks. The page says what is missing when one opens. *Revisit when* the owner has one.
- **Segment play items (still pictures and short clips in `SEGMENT`) and a CD-i disc's own program are not
  played.** None of the measured discs has segments.
- **A disc image needs its cue sheet.** A `.bin` alone is refused with a message saying so; the cue is what says
  where each track lies. Images in other forms (`.img` with `.ccd`, `.nrg`, `.mdf`) are not read. *Revisit if*
  someone has one.
- **A copied disc folder (`MPEGAV/AVSEQnn.DAT`) is read from the public layout of its wrapper** and is untried on a
  real copy.
- **A Video CD is always shown 4:3.** One measured disc states a pixel shape that would make a 1.22:1 picture, which
  no television showed; a Super Video CD is shown at the shape its MPEG-2 header states.
- **A second soundtrack is picked per track.** The next track starts on its own first stream. No measured disc has
  two.
- **Sound at 44.1 kHz is resampled to the player's 48 kHz** by the engine's own resampler.
- **On the NAS: Original only, no buffer-first, no fansubs, not in the encoder.** A Video CD is offered to a device
  under the same rule as a DVD (it needs the MPEG decoder); the manifest doesn't count a track's bytes, so the
  pre-flight never offers to buffer first. A cue sheet that is not a Video CD (an audio CD, a game) is read once
  per server start and then left alone; an image still being copied, or with its first track's file
  missing, is left for a later scan; one that lacks a later track's file is listed, that track unplayable. Copied
  `MPEGAV` or `MPEG2` folders are not listed by the NAS (they open from your own drive only). A site older than the NAS is never listed one, as with HD DVD, and can show an empty title the same way.
- **An image is listed as its folder when it is the folder's only image**, and by its cue file's name when the
  folder holds several or the image lies in a library root.
- **Two Video CDs whose track files have the same sizes share a key.**
- **What was checked on a real disc** (`tests/local/vcd.test.ts`, 2026-12-03, read over the network): the two
  images of one NTSC film (Video CD 1.1, 352×240 at 23.976) open with no warnings and every track's length by
  sectors agrees with its pack clocks; the film tracks (56.1 and 56.9 minutes, 8 and 9 entries) read from their
  start, middle and last minute with a decoded picture at least every 42 ms and sound stamps at most 105 ms apart
  (a packet holds up to four frames), the WASM decoders failing no frame; every entry has a sequence header within
  three sectors; twenty seeks on each start at most 0.95 s before the asked time. **Not checked:** a PAL disc end to
  end (two were measured for the format notes, tables and the first sectors only, and are no longer on the server),
  a Video CD 2.0, any Super Video CD, and none has been watched in a browser by the owner.

## Super Audio CD (first stage)

- **The 5.1 channel order and the low-frequency channel's level are untried.** Nothing measured declares the order of
  the six channels; it is built to the publicly described one (front left, front right, centre, low frequency,
  surround left, surround right), and whether the low-frequency channel needs a gain is not known. Both wait for the
  owner to listen to `SACD_IMAGE_A`'s 5.1 area. *Revisit when* that listen is done.
- **Phones start in stereo.** The constrained memory profile starts an album in stereo and, when the disc's 5.1
  area is DST and the disc also has a stereo area, offers only Stereo in the Audio menu. An album whose only area is a
  DST 5.1 one plays it. How fast a phone decodes DST 5.1 is unmeasured (the Mac measured 7.7 times real time in a
  probe). *Revisit when* the owner's iPhone has run it.
- **FFmpeg 9.0.2's `dst` decoder decodes a DST frame stored not coded to wrong sound.** Seikou sends such frames to
  the plain DSD decoder itself. A click of a fraction of a millisecond may remain where a stream switches from a
  not-coded frame to a coded one, and at a coded stream's start and after a seek, because FFmpeg's DST decoder keeps
  filter history that nothing outside it can clear. On the owner's DST disc all 600 frames sampled (300 per area) were
  coded. *Revisit if* FFmpeg's tag moves to a release that fixes it.
- **DST decompression has no committed fixture.** No free DST encoder exists, so the synthetic disc's 5.1 area uses
  not-coded frames; coded DST is checked only by `tests/local/sacd.test.ts` against the owner's image.
- **What the real images showed** (`tests/local/sacd.test.ts`, 2026-12-04, three images read from the NAS): all three
  passed the whole test once (12 of 12). On `SACD_IMAGE_A` both areas open and line up, every track start lies
  inside the sound in each area, 300 of 300 frames decoded in each area with none failed (every one of them DST-coded),
  and 10 of 10 seeks were exact in each area. On `SACD_IMAGE_B1` and `SACD_IMAGE_B2` (one stereo area each, plain
  DSD) every track start lies inside the sound, 300 of 300 frames decoded with none failed, and 10 of 10 seeks were
  exact. **Not checked:** how any of it
  sounds (below), a 5.0 or other channel count, the plain DSD 5.1 packing.
- **What `packages/sacd/FORMAT.md` lists as not established stays unread.** The album title's place in the text
  sectors rests on two of the three images. Only character set code 1 is decoded; text in another set shows as
  "Track n".
- **Pauses between tracks play as part of the album.** A real disc has a few seconds between some tracks that belong
  to no track. A chapter is at each track's start, so a pause sounds at the end of the track before it. The album
  starts at the first track, skipping the disc's lead-in.
- **Picture in Picture and the video's own fullscreen are unavailable for an album**: they present the `<video>`
  element, and an album has none. Fast forward, rewind, slow motion and frame step are hidden for an album.
- **The visualizer has limits.** The lowest two octaves of its C2 to C7 range share analysis bins at the 8192-point
  window, so a bass note lights neighbouring bands as well as its own. The analysis keeps running while the visualizer
  is Off (about 8 ms for each second of sound), so switching it on shows the music at once. Beam's shadow blur is
  unmeasured on phone GPUs (Score drawing its canvas onto itself on an `OffscreenCanvas` scrolls its history in
  Chromium, Firefox and WebKit, as `tests/e2e/sacd.spec.ts` shows).
- **The visualizer's step-down judges lateness against the display's own interval** (`VisualizerPacer` in
  `packages/engine/src/visualizer/visualizer.ts`): the lower quartile of the last 30 intervals between presented
  pictures, kept between a 120 Hz and a 24 Hz display's, and forgotten at a seek, an area switch or a mode change
  (60 Hz until new intervals come; a pause, a wait or a hidden page only leave out the interval across them). A steady 30 Hz display (an iPhone in Low Power Mode) stays at full
  quality. A display that changes rate while playing (Low Power Mode turned on mid-album) is judged against the old
  rate until about three quarters of the last 30 intervals are at the new one, so it steps down to the lowest step
  within a few pictures and comes back up over about two seconds. The same absorbs lateness that lasts: a device
  that becomes slow and stays slow steps down, then is read as a slower display and climbs back to full quality
  while still slow; and a device that is late at every picture from the start, or from any seek, area switch or
  mode change (where the estimate is forgotten), is not told from a slower display and never steps down.
  *Revisit if* a phone is seen to sit stepped down on a steady display.
- **On the NAS:** an image with the SACD signature whose tables can't be read is listed and fails on opening
  (`disc-changed`). A client that does not announce the format (`formats=…,sacd`) still sees the image's folder,
  empty. Two or more images lying loose in a folder whose name does not read as a release become separate releases
  named by their file names; a release folder holding
  `Disc 1` and `Disc 2` folders, or a folder that reads as a release, keeps its images together, and so does a folder
  whose loose images are all named only for their place in a set (`CD1.iso`, `Disc 2.iso`, by the rule the folder
  walk uses); one title-like name among them splits the folder as before. That rule also takes `Volume 1.iso` and
  `Volume 2.iso` for a set, so two separate volume releases lying loose in such a folder become one release. Quality levels and buffer-first are off
  for these discs; they play at Original. A read-speed probe of an image reads its first area's sound, not the
  lead-in, and an image gone or unreadable answers `disc-changed`.
- **The music filing rules moved to version 9** (`MATCH_RULES_VERSION` in `packages/titles/src/match.ts`). At the first scan after the NAS is updated every
  disc is matched again. A music title's id is a hash of its group (the release folder), so a release whose grouping
  changes (images in `Disc N` or `CD N` folders now join the folder above; loose Super Audio CD images split; an
  image's name loses `.iso`) gets a new id, and an old link or bookmark to it stops resolving. Owner choices are keyed
  by disc and are kept; where two discs with different owner-given release names merge into one release, the first
  disc's name is used. *Revisit if* stale music links matter: the old group could be mapped to the new.
- **Two areas that line up keep their own track starts.** Areas are one album when their track starts agree within
  75 frames (one second). The playlist's marks are the first area's; while the other area plays, the chapters are
  that area's own track starts and the length its own end (`albumChapters` in `player.ts`, `sacdChapters`), so a
  chapter change comes with the sound's track start. The playlist is as long as the longer area, so neither is cut
  short; the shorter ends with its own reads.
- **What the player checks at open, and what it lets degrade.** An area whose track starts are out of order or at or
  past its end, or whose channel count is not 1 to 6, makes the image unreadable; an area with no tracks is left out
  with a warning (the image is unreadable when it has no other). An access list that runs outside its table is
  dropped (a DST seek then estimates and refines), and a track text that runs outside it gives that track "Track n". A
  DST frame being put together that passes `channels × 4704 + 1` bytes (a frame stored not coded, the largest there
  is) fails the read, so a damaged image never makes the reader hold an area. Errors from `@seikou/sacd` carry a code
  (`cut-short` or `unreadable`); the engine shows one of three messages by code and never the package's own words.
- **A picked folder of images is not a disc.** A folder holding one `.iso` that is no Super Audio CD is told to open
  the image with **Open disc image**; a folder holding two or more `.iso` files and no disc folder is told to pick one
  that way (`MULTIPLE_IMAGES` in `paths.ts`). Both keep their codes (`not-bdmv`, `multiple-discs`).
- **The album caption finds the control bar whichever mounts first**: a callback ref watches its parent for the bar
  and the bar's size, so the caption stands above it when its text arrives after the album opens or the bar comes
  later.
- **How it sounds has not been judged by ear.** The conversion from DSD (a decimation from 352.8 kHz to 88.2 kHz,
  then the engine's resampler) was measured, not listened to; the first listen to real music is the owner's.

## Apple TV app (first stage)

What the app does and what it leaves out is in [tvos/README.md](../tvos/README.md); the designs are
`docs/superpowers/specs/2026-12-25-apple-tv-app-design.md` and beside it, for the controls while something plays,
`2026-12-26-apple-tv-playback-controls-design.md`, for interlaced video
`2026-12-26-apple-tv-deinterlacing-design.md`, and for the still behind a Java menu
`2026-12-26-apple-tv-background-stills-design.md`, and for surround and lossless sound
`2026-12-27-apple-tv-surround-design.md`.

- **Surround was heard on one receiver only.** It was heard in 7.1 over HDMI to a receiver on 2026-12-27, where the
  route named its eight loudspeakers (left, right, LFE, centre, side left, side right, rear left, rear right). The
  video lagged there where it had not with stereo; with the sound's per-sample loops in C
  (`tvos/app/Sources/Player/audio-kernels.c`) the lag is gone (the owner's check, 2026-12-27, the same disc and route).
  The first `sound time:` line said 137.9 ms of script per second played (decode 21.6, mix 4.4, write 1.8, push 110.1),
  the second, for the rest of the disc, 23.5 (decode 16.8, mix 3.5, write 1.1, push 2.1). The first line's push has the
  output's start in it, which was not timed by itself: about a second, once a disc, in which the script does nothing
  else. Still unverified: a 5.1 route, AirPods, a route change mid-disc, the display's switch to HDR (which may stop the
  output), and TrueHD on the television. Which loudspeaker each channel is for is read from what
  tvOS says of the route and of the app's output, and a route that says something unforeseen plays in stereo; the
  console's `sound route:` line says what it said. Atmos and DTS:X heights are not carried. *Revisit with* the owner's
  check.
- **Some of the sound's work is still script.** Night mode's compressor, the lift easing in after a switch, the reading
  of LPCM streams into samples and a Super Audio CD's DSD filter run per sample without a JIT. *Revisit if* a
  `sound time:` line shows the decode or mix share high for such a stream.
- **The decoders are built without assembly** (`tvos/build-audio.sh`), so that they give the samples `audio.wasm` gives
  and the tests can hold one to the other. *Revisit if* a stream is too slow on a television.
- **Their speed has not been measured on a television.** The design asks 20 times real time for 7.1 at 96 kHz; the
  simulator, on the Mac's processor, is far past that. *Revisit with* `tvos-spike`'s `--script audio` on the Apple TV.
- **A route change keeps the disc's ring.** A receiver switched on mid-film gives surround only from the next disc
  opened, as a new ring mid-play would mean reading the stream again from a new clock base. *Revisit if* it happens often.
- **A route change drops about a third of a second of sound**, what was queued in the output put away. *Revisit if* a
  route that changes by itself makes it heard.
- **Some routes that could play surround play stereo.** A route whose output fails to start in six or eight channels
  (as one still renegotiating HDMI might), or that the system stops four times, is played in stereo until it changes or
  another disc opens. A route that has not taken the channels yet when it is read plays in stereo until it is read again.
  A 5.1 route whose ports name side surrounds while the app's output names rear ones is not placed. *Revisit with* the
  console's `sound output:` and `sound route:` lines of a case that is seen.
- **A stereo output that fails is tried again every second.** When stereo does not start, or the system has stopped it
  four times, the sound and the picture stand still until a try succeeds: there is no message on screen. A try asks the
  route nothing and waits for nothing but the system's own start of an output, and the log has at most one line on it
  in 30 seconds. After 30 seconds played without a stop, the stops before are forgotten, on a surround output too; one
  that has gone to stereo for its stops stays there until the route changes or another disc opens. *Revisit if* a
  `sound output:` line says "it is tried again every second" on a television.
- **A route that changes while a disc's manifest is being fetched** leaves that disc on the ring the old route had,
  folded down or on the front pair. *Revisit if* it is seen.
- **Real DTS-HD Master Audio and 7.1 are tested only where FFmpeg's test streams have been fetched**
  (`scripts/fetch-dts-samples.sh`): no free encoder makes them, and they are not committed. CI does not fetch them, and
  TrueHD 7.1 is in none of them. *Revisit if* an encoder turns up, or a lossless stream is found that decodes wrongly.

- **Little has been measured on a real Apple TV since the screens were built.** The owner has used the app on one
  (2026-12-26): resume, HDR and Java menus work. The rest was checked in the simulator, which has a JIT, no HDR display
  and no television behind it. Not looked at: how fast the library, a title and the sheet come up, the television's
  switch to a film's frame rate or HDR and back when the player closes, and whether the pairing and the places waiting
  to be sent are still there days later (they are in the app's preferences, the only storage tvOS doesn't empty by
  itself). *Revisit with* the rest of the owner's check.
- **Subtitle and menu colours over HDR video in the app rest on one disc, and on no television yet.** Since
  2026-12-27 the app reads a disc's subtitles, menus and Java graphics as BT.2020 with the PQ curve once a picture of
  an H.265 stream whose parameter set names that curve has been shown (`OverlayColours` in `tvos/js/engine-parts.ts`;
  the script hands the app the engine's tables, `pqColourTables`, and `Overlay.swift` applies them a pixel at a
  time), with graphics white (203 cd/m²) as the layers' white, as the site does on its HDR overlay route but without
  that route's gain: how bright tvOS shows an ordinary layer's white over HDR video has not been measured. Before,
  the app showed them as stored, which is dull and grey; the owner saw that on an Ultra HD disc's Java menu. The
  reading is kept between playlists and until the disc is closed, for palettes too (the site's palettes go back at
  each playlist until a frame comes). A Java plane drawn in ordinary colours is left as it is, judged as on the
  site (`PqLikelihood`; the app counts the bright pixels, the script decides). Checked by tests of the script and of
  the conversion's arithmetic only.
  *Revisit when* the owner has looked at such a menu and at subtitles over an HDR film on the television: too dim or
  too bright against the film is the gain; wrong colours are the tables or the matrix.
- **Interlaced video is deinterlaced, and no television has shown it yet.** It has run in the simulator only, on two
  test discs made for it: live video, and film in 3:2 pulldown. An H.264 stream is taken for interlaced by its own
  parameter set, not by the clip's format as on the site, and the site's deinterlacer then decides everything
  ("Deinterlacing" above); the app measures and draws the pictures on the GPU. HEVC, progressive video and the levels
  the NAS re-encodes are shown as decoded. There is no switch to turn it off. The tests' pictures are coded in frames:
  a disc coded in single fields has not been tried. *Revisit with* the owner's check, listed next.
- **What only the owner can check of interlaced video, on a television:**
  - combs gone on live footage (a 1080i concert or documentary), and smooth pans on film carried as 1080i;
  - the sound in step with the picture through both;
  - the television's mode following a change of cadence, without going back and forth on a film with video inserts;
  - a seek and a pause: the picture after a seek is whole, and a paused one does not shimmer;
  - the background of a still menu on an interlaced disc;
  - Home and back, playing and paused: there is a picture before Play is pressed, and leaving just as a picture is handed
    to the display layer doesn't stop the app;
  - what the system's display layer does with pictures given to it a second time, or whose time has passed;
  - a change of format in the middle of a stream;
  - memory: about 270 MB of pictures at 1080i in normal playback and about 307 MB at worst, by calculation: at most 24
    decoded ones that the deinterlacer holds or is still to take, and about 75 drawn ones waiting for their time. It
    doesn't grow with the length of the disc, a slow GPU or a pause;
  - what happens when the GPU refuses work because the app has left the screen;
  - a disc coded in single fields;
  - what reading each unit for its field flags costs the script, which has no JIT there;
  - the colours beside a moving edge, which the simulator's decoder gets wrong (below).
- **The simulator's decoder gives wrong colours beside a moving edge on the interlaced test stream.** Pale patches stand
  beside the moving bar from frame 51 on. They are in the decoder's own output, before the deinterlacer touches
  the picture; the brightness equals FFmpeg's. *Revisit with* the owner's check: a television's decoder may not do it.
- **When deinterlacing fails, the stream goes on with both fields in one picture** until the playlist is opened again.
  Up to half a second of picture is lost at that moment, and the log says why once.
- **A still whose deinterlacing fails shows nothing.** Its only picture was kept for the deinterlacer and is dropped with
  the failure, and no other follows. *Revisit if* a menu on an interlaced disc comes up without its background.
- **A television that can't keep up gets simpler pictures.** When pictures come late, the missing lines are drawn the
  cheap way, for the rest of the playlist; if that is not enough, live video is shown at one picture a frame, until the
  viewer seeks or skips a chapter. A seek the disc then refuses counts as well.
- **A television too slow even for that shows both fields in one picture, combed, and the sound goes on.** Once pictures
  are more than two seconds late and none has been less late for a second, deinterlacing stops for the stream as after a
  failure, and the log says `Deinterlacing off for this stream: the pictures are too late, and do not catch up`. It doesn't
  wait for the simpler pictures to be tried first. Until then the pictures fall behind the sound, and one much too slow
  can lose the sound for a moment. Tried in the script's tests with drawing two and six times too slow (about half a
  second of silence at six), on no television.
- **The television is asked for another rate only after ten seconds of it.** Film whose credits are live video stays at
  24 pictures a second for their first ten seconds. An interlaced stream only ever has it asked for film's rate or
  the stream's field rate, also while it is shown with both fields in one picture, and pictures that come one a frame
  count as the field rate. So film that opens on a second or more of black, which looks progressive until something
  moves, starts at 60 and goes to 24 after ten seconds of film: one change more than needed.
- **A disc's picture-in-picture video ends the deinterlacing of the film behind it.** The app doesn't show such windows, but
  a disc can still start the second video. The app deinterlaces for the decoder made last only, so the film's pictures
  are shown with both fields in one until the playlist is opened again. Both videos also go through the app's one
  decoder, progressive ones too, and what that looks like has not been seen. *Revisit with* picture-in-picture in the app.
- **A stream that changes from interlaced to progressive in the middle may show later pictures first** for a moment: the
  progressive ones don't wait for the last interlaced ones to be drawn. The player normally opens the playlist again
  where the video's format changes, so this should be rare.
- **A seek between two key pictures of interlaced video makes the GPU work on pictures nobody sees**: those from the key
  picture up to the time asked for are measured and drawn too.
- **After Home, a paused progressive film may have no picture until Play** when it has gone more than 600 pictures
  (25 seconds of film) without a key picture that stands alone, as discs with open groups of pictures can. To make the
  picture again the app decodes from the last such key picture, and it keeps no more than the first 600 units after it.
  An interlaced stream can begin again at any group of pictures and doesn't have this.
- **After a seek on a paused film the picture can be up to 0.35 s before the time shown**, and a change of quality while
  paused shows an earlier picture than the one paused at. The picture's clock is held back by the sound's lead. Seen in
  the simulator on progressive and interlaced discs alike; left as it is.
- **The still behind a disc's Java menu is shown, and no television has shown it yet.** Which still shows, where, whether
  it fits the memory and when it goes is the engine's to decide (`BackgroundStill`, `packages/bdj/src/background.ts`), as
  on the site. The app decodes the file, keeps the picture and puts it on a layer under the video's
  (`tvos/js/stills.ts`, `Still.swift`), and it puts the film in the part of the screen Java gives it. In the simulator
  (tvOS 27.2) a still shows in the bars beside a 4:3 picture and once the film's picture is removed; a television's
  display layer may differ. *Revisit with* the owner's check, listed below.
- **No run has shown a still through the whole app with a Java disc.** The script's tests run the engine, Java and a test
  disc on a stand-in for the app in memory; the Swift tests call the app's functions directly. No end-to-end run exists
  against the NAS stand-in, whose titles don't include that disc.
- **What was left out of the stills behind a Java menu:**
  - the clip region of a film Java places: the whole picture is fitted into the place, so its proportions can differ from
    the window the menu drew. The log says `BD-J: the clip region of the video is not applied`, once a disc;
  - a gain under an HDR film: a still is drawn as the menu is, so the two should be equally bright;
  - a still over the engine's budget, 16 MB decoded on the app's memory profile: two of 1920×1080 fit, one of 3840×2160
    doesn't, and the menu then shows without it;
  - files other than PNG, JPEG and GIF, and any picture of a GIF after its first;
  - decoding on a thread of its own: a still is decoded on the script's thread, which waits for it. The sound is kept
    0.35 s ahead, which should cover it.
- **When a menu lacks its background, the log says whether its still was refused:** `BD-J: a background image could not be
  decoded: …`, or `BD-J: a 3840x2160 background image (31.6 MB decoded) is over the memory budget of 16.0 MB`. Of what
  else a disc's Java says, the app keeps only lines with "error", "exception" or "fail" (`bdjLog` in
  `tvos/js/engine-host.ts`).
- **The last picture of a playlist that has ended goes only when a still is up.** With a still behind the menu and no
  playlist playing, the film's last picture is removed so that the still is seen, for progressive and interlaced film
  alike. Without a still it stays on the screen under the menu, where the site paints black.
- **A damaged still may show in part.** tvOS gives a picture for a file that is cut short (seen with half a PNG in the
  simulator), where a refusal, and so no still, was expected.
- **A still that is both turned and marked with pixels that aren't square is squeezed.** A file whose horizontal and
  vertical dots per inch differ is shown at its right size, but not when its EXIF data also turns it. *Revisit if* a disc
  has such a file.
- **What only the owner can check of the stills, on a television:**
  - a real disc's Java menu with a still behind it: the still is there, in its place, with the menu over it;
  - a menu that plays the film in a window: the film is in the window, the still around it, the proportions right.
    With a still up, every reopening of a playlist (another quality, a jump that opens it again) empties the window until
    the next picture arrives; the site paints black at the same moment, but the gap may be longer on a television;
  - going back to such a menu after a film, progressive or interlaced: the still, not the film's last picture;
  - a still under an HDR film in a window: neither glaring nor grey beside the menu;
  - leaving the app and coming back with a still up: it is still there;
  - stopping the disc and opening another: nothing of the still is left, and the film fills the screen;
  - whether the sound or the menu stalls at the moment a still appears.
- **The JPEG pictures a disc's Java loads have not been seen end to end.** The app decodes them with the system's
  decoder (`Jpeg.swift`, through `java.ts`). Each half is tested, but no test disc loads a JPEG, so the whole path from
  Java to the screen has not run on a disc known to use it.
- **VoiceOver and Reduce Motion were never switched on in the running app**, only tested through the code that reads
  them; for what slides, Reduce Motion is tested only at the function that chooses the animation. VoiceOver reads a row
  of the panel that the focus can't reach yet as dimmed, though it can be chosen once the focus is in the list. *Revisit
  with* the owner's check.
- **The pairing code is typed on the television's own keyboard**, and that is checked in the simulator by pressing the
  remote's keys: the code is grouped as it is typed, a deletion crosses the dashes, and the keyboard's Done sends it,
  so Pair is needed only to try the same code again. Typing from an iPhone nearby and dictating were not tried.
- **Discs with Java menus are slower than on a computer.** tvOS gives an app no JIT. On an Apple TV 4K (2nd generation)
  Java's first drawing took about 6 s in the measuring app, and an animated menu dropped some of its drawings. What a
  disc's Java saves (bookmarks, settings) lasts until the disc stops. *Planned:* [roadmap](roadmap.md#later-bigger-pieces).
- **A place saved from the television can lose the choice of text subtitles for the next episode.** The app draws no
  text subtitles. It keeps what an episode's place already says of them, but an episode with no place yet is saved
  without any, and the NAS takes a disc's defaults from its newest place: the next episode opened on the site then
  starts without the text subtitles. *Revisit if* it happens to someone, or when the app draws text.
- **An episode may stay on its last picture for up to 300 seconds.** The app goes back to the title when a disc's
  program has nothing more to do, and a program that set the navigation timer, or holds a still, is waited for. Back
  asks whether to stop, and Stop leaves at once. *Revisit if* it is seen on real discs.
- **The navigation timer runs on while the app is paused or off the screen.** It counts the clock on the wall, as on
  the site ("Menus (HDMV)" above), so a disc can move on right after Play.
- **If the app's script hangs, Menu does nothing for 5 seconds, then the screen says to close the app.** Menu leaves
  the app there, but leaving only suspends it: it has to be closed from the app switcher.
- **Closing a disc on a slow NAS can show black for up to 1.5 seconds**, while the place is sent so that the title shows
  it.
- **The keychain failing while a disc plays reads as "no longer paired"**, though the pairing is kept: opening the app
  again goes on. Not seen; found by reading.
- **The screen saver stays off while a disc's menu is up.** It is let in only while playing is paused. *Revisit if* a
  menu is left on a television that marks.
- **A disc whose program plays something in a codec the app lacks shows black with a message**, until the program goes
  on or Menu.
- **A title seen to its end can turn up among the "not started" ones** that the library goes through when left alone:
  the NAS's list doesn't say what was watched. *Revisit if* it annoys: the list would need a mark for each title.
- **The title screen draws every row of a season at once, and its left column doesn't scroll.** Fine at the 26 episodes
  tried; a season of hundreds, or a title with many editions and related titles, is unmeasured.
- **Try again after an edition could not be switched loads the title again, not the switch**: pick the edition again.
- **Posters kept on disk are cleared only when a pairing ends** (as the pairing screen comes up); tvOS empties that
  folder when it needs the room.
- **A request the NAS never answers can take 60 seconds to fail while playing is paused.** The site's own, shorter
  timeout stands still while the player is held; the system's then ends the request. *Revisit if* a paused disc is slow
  to say that the NAS is gone.
- **A poster waits for as long as the script is stuck.** Asking the script for a picture's address has no timeout; the
  card shows its placeholder meanwhile.
- **A disc's Java program that leaves something drawn keeps the bar and the arrows away.** Whether a Java menu is up is
  whether the program has drawn anything, and a menu has the arrows and Select. Back and Play/Pause still work. Whether
  discs do this during the film is not known. *Revisit with* a disc that does.
- **Arrows no longer reach a Java program that shows nothing.** They are the player's then, so a program that listens for
  them during the film without drawing anything doesn't hear them. *Revisit if* a disc needs it.
- **An older Siri Remote, without arrows at the pad's edge, can't skip by ten seconds or scan.** It scrubs by swiping and
  reaches everything else.
- **A playlist can start with a text subtitle track (TextST), which the app can't draw.** The Subtitles tab lists such
  tracks as not playable, the one in use too, and nothing is shown until another is chosen. *Revisit when* the app draws
  text.
- **The times and the swipe distances are untuned**: half a second for a hold, 2 seconds a scan step, 5 seconds until the
  bar hides, 40 points before a movement is a swipe, a twentieth of the film for a slow swipe across the pad and a quarter
  for a quick one. *Revisit with* the owner's check.
- **Swipes are tested only through the code that reads them.** The simulator's tests press the remote's keys and can't
  touch its surface.
- **An episode opened from the library shows no button dimmed.** The engine ignores what a disc forbids while a playlist
  that was opened directly plays (`updateUoMask` in `packages/engine/src/nav/navigator.ts`), and that is how an episode
  starts. The disc's rules hold again once its own program goes on.
- **Quick skips on a paused film can each start a read from the NAS.** While the film plays, one skip waits for the read
  of the one before; paused, the engine doesn't tell that it is still reading.
- **A scan that a Java program starts after the key is up goes on until Play/Pause.** Letting go ends only a scan that has
  begun by then.
- **A Java program may hear Play twice** when Play/Pause is pressed just as a scan ends: the scan's own end sends one too.
- **A skip at the moment a playlist opens again where its video changes can land near its start.** The player counts its
  time from 0 again for that moment, and the skip counts from there. The controls wait during a change of quality, which
  opens the playlist again too, but don't know of this case. *Revisit if* it is seen on a real disc.
- **Two quick skips just before a change of quality can lose the second**, which is still waiting for the first when the
  playlist goes.
- **Taking a quality pick back can open the same version again.** When the first pick is then refused by the NAS, the one
  that takes it back still opens the version that is playing, with a short break.
- **A sound or a quality picked while the app itself holds the film, during a change of quality, shows the film as playing
  until the change is over.** The app holds it after it was left, or where a disc refuses a pause.
- **The timeline and the panel's rows don't grow when in focus**, as buttons do. The timeline would pass the
  television's safe area, and a wide row's words would move sideways.
- **Holding Back for about a second goes to the Home Screen.** That is the system's, and the app does not fight it: it
  holds the film and saves the place as it is left.
- **The panel opened from the bar leaves the bar up**, which covers the lower part of the picture, where subtitles are
  while they are being chosen. Opened from the film, by Down or a swipe, it leaves them in sight. *Owner's call:* the bar
  could go while the panel is up.
- **Play/Pause pressed within about a tenth of a second of returning to the app was lost in the simulator.** The next press
  works. Whether the simulator or the app drops it is not known.
- **After a sound is chosen in the panel, the simulator's tests find no element in focus**, though the row is drawn in
  focus and takes the keys. The cause is not known, and what VoiceOver does there is unchecked.
- **In a long list of the panel, rows that can't be chosen can stay out of sight.** The list scrolls with the focus, which
  passes over them, so those more than about five past the last row that can be chosen are never seen. The real case is
  the Chapters list of a disc that forbids a time search: no row can be chosen there, and only those round the chapter
  that plays show. *Revisit if* someone misses them.
- **Just after a sound is picked, its row can show the old sound's "core" or "lossless" mark** until the new sound's
  decoder reports, on the site's **Audio** menu too. A real fix needs the engine to clear its description of the sound
  where it accepts the switch: cleared in the page alone, the mark would not come back when both sounds decode alike.
- **The simulator shows the 1080p quality level in wrong colours.** The same kind of stream is right on a Mac's decoder.
  The tests check what the player says, not that picture.
- **The Swift side is tested only on a developer's Mac.** CI runs the script's tests; it has no macOS runner for the
  simulator's.
- **The app carries the BD-J class library**, which is fine on a developer's own device and not for giving the app to
  anyone else (its licence, `CLAUDE.md`). *Revisit when* that is wanted: it must come from the NAS.
- **The text of the LGPL 2.1 is not in the app**, though one of the deinterlacer's shaders and FFmpeg's audio decoders,
  among others, are under it; it is in the repository (`LICENSES/LGPL-2.1.txt`). An app its owner builds for themself
  doesn't need it inside. TestFlight, or any other way of giving the app out, does, with the notices, the source and a
  way to relink.

## Packages

- **The packages in `packages/` are source-only and unpublished.** Each ships its TypeScript sources, not built
  JavaScript or declaration files, and none is on npm, so another project consumes them as `file:` dependencies on a
  checkout (`npm install file:<repo>/packages/engine`, plus the `@seikou` packages it depends on, since `"*"` cannot
  resolve from the registry) and compiles them with its own TypeScript or Vite. `npm run package-smoke` does exactly
  that in a temporary project. *Revisit if* a project outside this repo needs them from a registry: that needs a build
  step to JavaScript and `.d.ts`, real version ranges between the packages, and publishing.
- **`@seikou/bdj` imports the other packages' internals.** It reaches `@seikou/engine`, `@seikou/bdmv`, `@seikou/nas`
  and `@seikou/ass` through their `./*` subpaths (`@seikou/engine/bdj-types`, `@seikou/bdmv/bdjo-parser` and
  others), not their roots, so it works only with packages from the same checkout. `@seikou/bdj-classlib`'s
  intrinsics import `@seikou/bdj`'s JVM the same way, which is why it lists `@seikou/bdj` as a peer dependency
  rather than a dependency (the two would otherwise depend on each other). *Revisit if* the packages are published:
  the BD-J interface would then need a declared surface in the engine's root.

## Editions

- **A disc in more than one place is set by hand** (specs
  `superpowers/specs/2026-12-11-films-on-a-disc-design.md` and `2026-12-13-places-on-a-disc-design.md`). An owner can
  list a disc under up to eight films and seasons, a movie and a series together or two series, each with its share of
  the disc's episodes; no disc is found to hold two films or two seasons automatically. Beside a release of the film
  alone, the shared disc is a second edition of that film, so the edition switch appears. A film's Continue watching
  card shows the disc, not which film was opened. *Revisit if* such discs turn up often enough that a guess is worth it.

- **An edition's key comes from its first set.** The key is built from the set's lowest-numbered disc when the edition formed, so a lower-numbered disc arriving later starts a key the owner's settings (name, region, preferred, moved discs) don't name. The owner re-applies them.
- **Picks follow the shown title.** A viewer's edition pick and the owner's preferred edition belong to the title as it is shown, so undoing a spin-off split drops them; pick again.
- **The first view of a picked edition rebuilds the library once.** After a library refresh, a viewer's first look at an edition other than the preferred one builds the catalogue for that pick, about 0.1 to 0.3 s.
- **A film extras disc with any playlist of 15 minutes or more that isn't marked as extras shows as its own edition.** Such a disc in a film's extras folder (a feature-length documentary, say) looks like a second release; the owner merges it.
- **The first deploy reads every disc again once.** Evidence from before editions has no languages, so each disc's evidence is read again once after the first deploy. Until an edition of unknown region has its languages, it can't count as Japanese or US for the preferred rule, so the preferred edition can change when they arrive.
- **Grabs of two releases that fit can merge.** A Shūkō grab whose key the season doesn't hold yet joins an edition it fits (one grab per volume is one release), so a grab of another release that clashes with nothing there (different disc numbers, episodes unknown) joins it too; the owner splits it by moving its discs. A film's grab never joins: every tagged release of a film is its own edition. A grab's key is read in each season on its own, so one that joined an edition in one season and is an edition of its own in another names each where it is.
- **A lone later volume joins the first edition.** A volume whose folder name matches neither set (a flat "Vol.7" after both sets) joins the first edition; the owner moves it.
- **One release re-read across parts can get two keys.** When season parts split a release's discs across two seasons, each season keys the edition from its own lowest disc.
- **A lone disc keeps two sets from numbering apart.** Two sets numbered two ways are numbered each on its own only when each holds two discs or more and neither set folder sits in the other's. A single disc beside them could be either set's, so the season keeps one numbering and the differently numbered discs go to Unsorted with no disc number; the owner files them.
- **Edition counts in lists.** A title card's disc count includes every edition's discs, and an unknown-region edition is labelled by its disc count alone.
- **A filter can lead a season with an edition the app can't open.** A title opened from a filtered list shows the first matching edition, even when all its discs are of a format the app did not say it opens (an HD DVD or Video CD set on an older site); the season then lists no discs. An edition pick does the same today. *Revisit if* such sets sit beside a Blu-ray release of the same season.

## A disc in more than one place

Spec `superpowers/specs/2026-12-13-places-on-a-disc-design.md`.

- **The encoder sees a disc only in its own filing.** The encoder app skips a disc's other places, so the episodes a
  second filing holds aren't encoded from that place: encode them from the disc's own filing. A film listed only on
  another movie's disc (Lantern Road on Starfall Wanderer's disc, say) no longer shows in the encoder's library at all.
  *Revisit if* encoding a second filing's episodes is wanted.
- **Saving keeps the matcher's filing as the owner's choice.** Save places pins where the matcher filed the disc as
  the owner's choice, so a later change of match can't move it from under the places that share its episodes. **One
  place only** clears the places but leaves that choice in place. *Revisit if* a pinned
  filing gets in the way of a better match.
- **A share needs the season's runtime.** A disc's episodes are found with the season's runtime, so a season with
  none (an own title's season, or an entry with no runtime) can't hold a share of them: the panel says the NAS can't
  tell the disc's episodes in that season, and such a season can only list the whole disc.
- **After going back to an older NAS server, season places stop showing.** An older server reads only the films
  record; season places are kept in `owner.json` beside it and come back with the newer server.
- **A disc filed in Unsorted shows only in its other places.** Its own filing stays in Unsorted, and the places the
  owner added list it as second filings. File it to have it shown in its own place too.
- **On a disc with both episode playlists and a play-all whose counts differ, a share counts whichever list the
  season's guess uses.** The guess may read either list, so a share's positions are counted in that list; the panel's
  count is the larger of the two.
- **A disc under two different series names the first one in Continue watching.** When a disc holds episodes of Tide
  Pool Diaries and of another series, Continue watching and Up next name the episode of the first title that lists
  the disc.
- **A copy of another release takes a slot of its own.** A disc of another release with the split disc's number gets
  its own slot in the season rather than sharing the split disc's, so the season shows two discs with that number.
- **Episodes on a title with no seasons are accepted but can't be set in the panel.** The NAS takes a share of
  episodes on a title whose entry is a series row with no seasons (an OVA row), but the panel offers such a title only
  the whole disc or a playlist.
- **The panel is checked by component tests; the browser test sets places through the API.** The NAS browser test
  lists a disc in two seasons by calling the route, and the panel's own steps (search, season, episodes, Save) are
  covered by its component tests only.

## Resolved (for reference)

- **Resolved: a Blu-ray's secondary video and audio were not played (2026-12-03).** The picture-in-picture window and its sound play, switched by the disc (SET_SEC_STREAM, BD-J's controls) or the viewer (PiP, 2nd audio); what is left is under "Picture-in-picture" in Video.
- **Resolved: a multi-angle Blu-ray play item always played its first angle (2026-12-03).** The selected angle's clip plays and PSR3 follows a player's rules; what is left is under "Multi-angle" in Video.
- **Resolved: a DVD menu of one still picture stayed black with the loading spinner (2026-12-01).** Such a menu is a single I picture ended by a sequence_end_code under minutes of sound. FFmpeg's parser holds a picture until the next one starts, and the deinterlacer holds a frame for the field after it, so neither ever gave it up and the player waited for a first picture for good. The decoder now ends its stream at a sequence_end_code (`WasmPictureDecoder.push`), marks that picture `endsSequence`, and the player flushes the deinterlacer after it.
- **Resolved: DVD track picks never reached the disc's program, and a resume could undo them (2026-12-01).** A pick in the Audio or Subtitles menu changed only the player's PSR1 and PSR2, so a DVD's own setup menu read stale SPRM 1 and 2, and a resume compared the saved SPRMs with the VM's start values and could put back a track a disc command had set. The navigator now writes the viewer's choice into SPRM 1 and 2 before commands run, before another program chain starts and before a place is read (`syncVmFromStreams`), and a resume takes the saved SPRMs as its baseline, so the place's tracks win.
- **Resolved: a DVD's label showed only in the folder browser and the pre-flight (2026-12-01).** `DiscRef.format` carries `dvd`, and a title's disc rows show the **DVD** label.
- **Resolved: HDMV TextST streams and PG on sub-paths were not decoded (2026-11-30).** Both play now (the Subtitles menu lists them), TextST by a port of libbluray's decoder and renderer that matches its pixels and timing in every comparison (the vm-trace TextST goldens, with Seikō's additions off). What goes beyond libbluray, all unverifiable against it and pinned by `tests/textst/golden/additions.json` instead: outlined text, italic, character codes other than UTF-8, continuous dialogs, palette updates, forced dialogs shown with subtitles off, viewer text styles, and PG on a sub-path, which libbluray never shows. Text direction stays open (above).
- **Resolved: the read-ahead cache was one per origin, not per tab (2026-11-20).** A second tab could clear the first tab's cache folder, and two tabs on the same disc competed for the same files until one fill gave up. Each disc folder now has a Web Lock, held while a tab has it open: a second tab on the same disc takes a folder of its own (`<disc>.1`, up to eight), and clearing (another disc, a disc not on the NAS, the 24-hour expiry) removes only folders whose lock is free (`read-ahead-cache.ts`).
- **Resolved: a disc program's own audio choice at a level was ignored (2026-11-20).** A level's playlists list only the stream it carries, as stream 1, so the program's PSR1 was clamped to 1 at every play item. The program now reads the level's playlists with the original's audio streams (`withOriginalAudio`, `disc/level-program.ts`), so PSR1 keeps the disc's numbering; the level's stream plays whatever PSR1 says, and when the program (or a pick) wants a stream the level doesn't carry the engine sends `levelAudioWanted` once and the player reopens the level with that audio, as the stream would change at the original. A level switch sets PSR1 to the stream it carries, and a disc opened at a level starts with PSR1 there, so the program's language default doesn't restart the level at once; only a stream the program sets itself does.
- **Resolved: a level switch during a BD-J time still restarted the still's timer (2026-11-19).** The restart carries the still's end (`RestartPoint.still`), so the reopened playlist meets the still again with the time it had left; the same holds for a switch of video path or shaders.
- **Resolved: the level Audio menu ignored the disc's `primaryAudioChange` UO mask (2026-11-19).** At a re-encoded level the Audio menu is greyed with the disc's reason whenever the mask forbids an audio change, as at the original (`AudioMenu.tsx`).
- **Resolved: a drive gone for good kept showing its last discs (2026-11-10).** A root missing or empty at a scan still keeps its discs, so a drive briefly unmounted doesn't empty the library; NAS settings now lists the drives (`GET admin/drives`) and offers **Forget its discs** for one the last scan didn't find (`POST admin/drives/<name>/forget`, `Library.forget`). The root stays configured, so the next scan that finds it lists its discs again.
- **Resolved: a chapter upload stored without its title was on no owner screen once its disc was gone (2026-11-10).** NAS settings lists every upload (`GET /api/subtitles?all=1`, owners only), the ones not attached first, each with Delete.
- **Resolved: cancelling the encoding prompt of a stored pick showed the failure notice after 10 s (2026-11-10).** The controller counts cancels (`PlayerController.encodingCancels`), and the pick's wait stops quietly on one.
- **Resolved: the Caddy Tailscale certificate was renewed by hand (2026-11-10).** The certificate behind the owner's Tailscale address was issued by hand on Aug 31 and would have lapsed on Nov 29, stopping every site behind Caddy. tailscaled renews a certificate only when it is asked for one, so a daily cron job on the NAS (`~/caddy/renew-ts-cert.sh`, outside the repo) asks it, and when the answer differs from the files Caddy reads it checks the pair, backs up the old files, puts the new ones in place and reloads Caddy (never restarts it). Letting Caddy fetch its own Tailscale certificate would need the tailscaled socket in Caddy's container, which means recreating it.
- **Resolved: Mark checked couldn't file a disc into an AniList season the NAS held no disc of (2026-11-10).** The encoder looked for the season in the NAS's catalogue, which has it only once a disc is filed there. The NAS now answers an AniList entry's series and season with `GET admin/anilist-place/<id>` whether or not a disc is filed (`routes/admin.ts`, `TitleService.anilistPlace`), and the check asks it.
- **Resolved: Music shelf: library-wide search didn't match a looked-up title (2026-10-22).** `searchNames` (`src/ui/nas/title-model.ts`) now reads a release's title, concert name and artist names as well as the folder-derived ones.
- **Resolved: Music shelf: Various artists was not last in the 五十音 alphabet order (2026-10-22).** `artistIndex` (`src/ui/nas/artist-model.ts`) keeps it last after `japaneseOrder`, as in A–Z.

- **Resolved: the quality levels reached the UI (phase 2, 2026-10-22).** The pre-flight picks a level, the player's Quality menu switches it, and the owner's admin screen lists what the GPU is encoding.
- **Resolved: a place saved at a pause trailed by up to 250 ms (2026-10-21).** The engine reported time every 250 ms, so a pause saved the last report. A pause now sends the stopped clock's exact time before the `paused` state (`Player.pause`).
- **Resolved: an upload whose title id changed was hidden from the owner's title screens (2026-10-21).** A title's listing now includes episode uploads by its disc keys when the title id they name is gone (`routes/subtitles.ts`); they show under "Not attached", where Edit re-attaches them.
- **Resolved: subtitle upload progress was reported only at the end (2026-10-21).** fetch can't report a body's progress and Safari can't stream one, so an HTTPS upload goes through XMLHttpRequest's upload events, and over WebRTC the body is counted as the channel reads it (`src/ui/nas/upload-progress.ts`).
- **Resolved: two flaky server tests (2026-10-21).** `server/src/rtc/peer.test.ts` ("refuses a fifth offer…") waited
  on the internet: werift falls back to `stun.l.google.com` when a peer connection has no STUN server, and
  `setLocalDescription` waits for that query, so every answer took a round trip to Google, and on a slow network the
  answers outlasted the test's 300 ms `unopenedMs` ("the peer closed while answering"). The tests now run a loopback
  STUN server. `server/src/auth.test.ts` ("lets an owner list, mint, delete and revoke") ended while the rescan it
  started was still writing `library.json` under the temp folder, so `afterEach`'s `rmSync` sometimes failed with
  `ENOTEMPTY`; the test now waits for the scan.
- **Resolved: large animated text missed the libass pixel budget without GPU canvas rasterization (2026-10-16).**
  The cause was not glyph rasterization but the direct path for runs reshaped every frame: it shrank its
  supersampled canvas with `drawImage` at `imageSmoothingQuality = 'high'`, which Chrome filters differently on CPU
  and GPU canvases (`anim` at 2500/2999 ms gave 736 and 526 differing pixels against 326 and 381 with
  `--disable-gpu`, plus the spin at 5000/5500 ms). The factor is now a power of two halved in bilinear 2:1 steps,
  the same 2×2 box filter as the mask path, so all fixtures pass with and without the GPU on macOS Chrome. The
  `ass` CI job passes on the Linux runners and gates the deploy again; `ASS_BUDGET_SCALE=8` still covers the runners'
  draw time.
- **M4b porting bugs found by the HDMV_DISC_A gate (fixed in the port, 2026-10-15).** Runs were snapped to 1/8 px by
  each glyph origin instead of libass's rounding of the first inked glyph's box centre; TrueType fonts that force an
  integer ppem had their ascender and outline size rounded too (only hinted advances are), which put whole lines
  1/32 px high; a fade counted as a shape change, sending the first opaque frame through the 1× direct path. The gate
  went from 66 layout and 112 pixel failures to only the auto-hinter exception above.
- **M4b review fixes (2026-10-15).** The cached coloured layers left the shadow offset out of their key, so two runs
  differing only in `\shad`/`\xshad` (or a `\t` on the shadow distance) drew the shadow at the first one's offset;
  the static event cache was bounded by count only (64 full-frame drawings could hold ~530 MB) and is now also
  bounded to 128 MiB; the controller imported its file sorting from `src/ui` (moved to `packages/engine/src/controller/drop-files.ts`);
  subtitle rows were keyed by file name, which collides for same-named files from different folders.
- **ASS rendering differences from Chrome's canvas, found by the HDMV_DISC_A gate.** Canvases created with
  `willReadFrequently` (CPU) approximate `blur()` with box passes: deviations under 0.8 px do nothing and larger ones
  step, so mask blurs are a Gaussian in JS. Both CPU and GPU canvases snap the baseline of text under ~256 px to whole
  device pixels (see above). Canvases that are only drawn into are GPU-backed: read-backs of the composited output
  were most of the animated draw time (p95 15 ms → 4 ms).
- **"Underruns" at the end of a playlist were the stream ending, not dropouts.** The output keeps running until the
  last video frame (plus 100 ms) so the clock can finish the picture, and every silent quantum after the audio ran out
  counted as an underrun (about 50 per playlist end; HDMV_DISC_A showed 57 from its First Play logo ending). Once all of
  a stream's audio is written the ring is marked draining and that silence is not counted; starting playback clears
  it. The local-disc gate now requires 0 underruns.

- **Milestone 3 real-disc gate passed (2026-10-15).** HDMV_DISC_A (HDMV) boots through First Play (a logo,
  then the 119 min feature); Top Menu opens its menu, Enter starts the feature, and its three LPCM tracks play in
  sync with 0 decoder errors. `npm run vm-trace` matches libbluray on HDMV_DISC_A for menu → feature (113 entries) and
  pop-up open → close (65 entries), plane hashes included. BDJ_DISC_A and BDJ_DISC_B (BD-J) still open to the
  picker (5c: no longer) with their main features, all tracks in sync.
- **Main-path menus muxed at a clip's start now show.** Playback started the first play item at its first EP map
  entry, skipping an IG display set muxed ahead of the first keyframe, and a PES was only complete at the next unit
  start on its PID, so a menu's last segment waited for the end of the clip. Both now follow libbluray (`_fill_clip`
  packet 0 for first and seamless items; `m2ts_demux` completion by `PES_packet_length`).

- **Looping playlists are no longer picked as the main feature.** BD-J discs can carry playlists that play one
  segment hundreds of times (BDJ_DISC_A and BDJ_DISC_B: `00149`, about 250 min). That one is the BD-J menu's
  background loop (seen in the BD-J spike and the 5b traces), not a decoy maze as first assumed; skipping it for the
  main feature remains right. The main feature is now chosen
  as libbluray's title list does (`disc/main-title.ts`, from `navigation.c`): loops (any segment more than twice)
  and exact duplicates are skipped, then chapters, video, HD audio, duration and stream count decide. The main
  feature is listed first, loops last. Differences: HD audio is judged by coding type (libbluray compares the
  channel-layout field there, which never matches), BD-J "known playlist" hints are not used, and a full tie goes
  to the lower playlist number. The local-disc tests now play `00040` and `00800`.

- **Milestone 2 real-disc gate passed (2026-10-13).** All 10 playable tracks of BDJ_DISC_A `00040` (TrueHD core,
  3× AC-3; HEVC video) and BDJ_DISC_B `00800` (DTS-HD MA core, 5× AC-3) played in Chrome at the local bounds
  (worst 16.9 ms mean / 34.5 ms max), with 0 decode errors and no underruns; each also decoded cleanly in Node
  at 0% and 30% into the film. Since the main-title fix, `LOCAL_DISCS=1 npx playwright test local-discs` covers
  these tracks directly. Not covered by a real disc yet: E-AC-3 and plain DTS (synthetic only for DTS).

- **File version checks** now match libbluray's `bdmv_parse_header`
  (`0100`, `0200`, `0240`, `0300`), checked against a libbluray clone at 448f896.
- **CLPI coding type `0xa0`** reads a stream language, as libbluray does.
- **Case-colliding disc file names** (for example `00001.m2ts` and `00001.M2TS` in one folder)
  are now refused with a `case-collision` error that names both files.
  Before, one of the two was dropped silently.
- **Open-GOP leading-picture skip is verified on the real disc.**
  78 of 123 sampled entry points on `HDMV_DISC_A` are non-IDR recovery points with leading pictures.
  In Chrome (which reports hardware H.264 support on this machine), 8 seeks all started on open-GOP keyframes
  and skipped 15 leading pictures, with 0 decoder errors and 0 audio underruns.
  The decoder now reports `openGopStarts` and `leadingPicturesSkipped` in telemetry,
  and `LOCAL_DISCS=1 npx playwright test local-discs` repeats the check.
- **The audio worklet's BigInt counter write was measured.** The BigInt load and store take about 21 ns (Node, Apple silicon).
  A whole `renderQuantum` takes under 0.4 µs (this figure includes the writer's work).
  That is under 0.02% of the 2.67 ms budget per 128-frame quantum at 48 kHz, so the counter was kept.
- **The fake `VideoDecoder` can deliver output late** (`asyncOutput` and `deliver()`, with `reset()` leaving
  queued output in place). The fake exposed a real gap: a frame from before a seek that arrived after `reset()`
  would have been presented. `WebCodecsVideoDecoder` now passes on only frames whose chunks it fed since the last reset.
- **The chapter guard is checked directly.** Tests cover skipping a chapter that starts under 0.5 s ahead.
  They also check that "next chapter" on the last chapter leaves the clock advancing,
  with no state change and no seek.
- **The `fsevents` install-script warning** is silenced (`"fsevents": false` in `allowScripts`).
- **Abandoned prefetch reads are cancelled.** `ByteSource.read` takes an `AbortSignal`.
  With a signal, `FileSource` reads through `Blob.stream()`, which measured as fast as `arrayBuffer()` in Chrome
  (200 MB in 84–98 ms vs 83–97 ms on the local disc). `PlaybackPipeline.stop()` and each new item cancel the old reader.
- **Holding or slowly dragging the seek bar snapped back.** On release Chrome can fire a trailing `change`
  after `pointerup`. Once the drag value had been cleared, it carried the old playback time, which seeked back there.
  The seek bar now holds the committed target until the engine reports reaching it, and ignores that repeat.
  Holding a control also keeps the controls from hiding.
- **E2E A/V sync bounds on CI.** The tests stay at 20 ms mean and 50 ms max offset locally (macOS: 11–15 ms and 21 ms).
  Ubuntu 24.04 containers with a PulseAudio null sink measured up to 15 ms mean and 41 ms max on native arm64,
  and up to 19 ms mean and 41 ms max on emulated amd64, which is close to the bounds.
  CI (`.github/workflows/ci.yml`) therefore runs with `SYNC_TOLERANCE_SCALE=1.5` (30 ms / 75 ms).
  *Revisit if* GitHub runs log `sync stats` well inside 20/50 ms, then drop the scale back to 1.
- **A stalled audio output now recovers by itself.** With two Chromes starting audio on one PulseAudio null sink
  (CI's two Playwright workers), the output took over 500 ms to start (heartbeat 8 after 1.2 s), so the stall
  detector moved playback to the wall clock. Audio came back only on the user's next seek or resume, which
  failed the disc3 audio E2E on CI. When the heartbeat moves again during playback, the player now queues a seek
  to the current time, which puts the clock back on the audio output. Reproduced and verified in an Ubuntu 24.04
  container (`--workers=2`): 4 of 4 runs pass with the fix, and the test fails without it.
