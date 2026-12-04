# Roadmap

What comes next for Seikou, in rough order. It is drawn from [known-issues.md](known-issues.md) (the source of truth for each limitation, with the reasoning behind it), the specs and plans in `docs/superpowers/`, and the status notes from each milestone. Sizes are rough: **S** is a day or less, **M** a few days, **L** a milestone of its own. Items marked *needs a disc*, *needs a device* or *owner's call* can't start until that is to hand.

Everything listed in [CLAUDE.md](../CLAUDE.md) under "What this is" is done: milestones 1 to 5e, cross-browser and mobile, the NAS server and title library, people and WebRTC, quality levels, the music shelf, fansubs, resume and the subtitle store, self-hosting and the docs, the packages and the developer site, the encoder and the Encodes library, HDR video through the video element with HDR labels and subtitles and menus over it at graphics white, disc preferences, deinterlacing, MPEG-2 and VC-1 decoding, and lossless and multichannel audio (TrueHD and DTS-HD decoded whole, 5.1 and 7.1 output; waiting for the owner's check by ear on a surround system), DVD-Video (folders and images, locally and from the NAS, with menus, subpictures and resume; waiting for a check on the owner's real DVDs), Blu-ray multi-angle (waiting for a check on the owner's one multi-angle disc), and a Blu-ray's secondary video and audio (picture-in-picture and its sound; waiting for a check on the owner's discs), and capability registers that say what the player and the screen can do (waiting for a look at an Ultra HD and a 3D disc of the owner's).

## Next up: behave like a real player

Seikou's Blu-ray navigation was ported from libbluray, which leaves out or simplifies much of what a licensed player does. [real-player-audit.md](real-player-audit.md) lists every place found where the two differ, the change needed, and the public sources that justify it (patents, the Blu-ray Disc Association's white papers, the GEM and MHP specifications, player manuals). Entry numbers below are that page's. Entries it marks as leads wait for a real player to show the behaviour. A change that departs from libbluray on purpose needs a switch the golden comparisons leave off, or a golden regenerated with the reason recorded.

| Item | Size | Notes |
| --- | --- | --- |
| **Small fixes already built:** hidden and search-prohibited titles (B2), PSR8 kept current (B6), the `BDMV/BACKUP` fallback (E2: the player, the NAS's library evidence and the encoder), 20-bit LPCM (E4) and palette entry 0xFF in PG streams (D7). What is left of them: quality levels, the fansub pass and the app's library screens don't read `BACKUP` (known issues). | S | |
| **Built: the navigation timer, Still Off and the masks (B1, B3, B4, B5, B8)** ([spec](superpowers/specs/2026-12-03-nav-timer-still-off-masks-design.md)). Playback keys a BD-J title asks for (F2) are built too ([spec](superpowers/specs/2026-12-03-bdj-playback-keys-design.md)). | S | |
| **Built: menu timing (C1, C2, C6, C9)** ([spec](superpowers/specs/2026-12-03-menu-timing-design.md)): the selection and composition timeouts, the activated state shown before a button's commands, compositions shown at their PTS. Button animation at the authored rate (C3) is built too. | M | |
| **Built: menus across updates (C5, C7, C8)** ([spec](superpowers/specs/2026-12-03-menu-updates-design.md)): a repeated display set changes nothing, a move to an invalid button is ignored, SD menus and subtitles drawn over the video's rectangle in BT.601. An update within an epoch keeps the page and the selection. A seek clearing a multiplexed menu (C4) is not built, on purpose: the library's menus are sent once per clip ([known issues](known-issues.md)). | S | |
| **A program's stream request (D4's lead):** whether `SetStream` for a stream the playing playlist lacks is refused, as the selection patent reads. Stream selection itself (D4, B11) is built. | S | confirm on a player first |
| **Subtitle decoding:** a PG switch without restarting playback (D1) is built for streams in the main clip (a switch to TextST or to PG on a sub-path still re-reads). BT.2020 PQ palettes on UHD discs (D6) are built (spec `2026-12-03-hdr-to-sdr-design.md`), unchecked on a real disc. Dropping partial display sets after a seek (D2) and Epoch Continue at seamless joins (D3) are built for PG streams in the main clip; the sub-path PG feed still starts at epoch starts only and resets at each play item. | M | "Playlist ends" below covers the PG re-read |
| **Sub-paths (D5, E5):** SubPlayItem sync times, multi-clip entries, audio on a sub-path. | M | no disc in the library is known to need it |
| **BD-J lifecycle and keys (F3, F4, F6):** press and release as separate events, the colour keys, `stop()` then `start()`, the rate really applied. `destroyXlet` on stop (F1) and the key interest table (F2, with no class-library patch) are built. | M | |
| **BD-J presentation (F5, F7, F8, F9):** video scaling and positioning, sounds from the JAR, JPEG images, media-time events. | M–L | class-library patches |
| **Trick play (B10):** fast forward and reverse from the EP map, slow motion and frame step, gated by the masks and reported to BD-J. | L | |
| **Video attributes per play item (E3)** and **the playlist's end at its OUT time (E1).** | M | E1 is a lead: confirm on a player first |
| **HDR to SDR, what is left (E8):** the conversion for PQ video on the canvas path is built (spec `2026-12-03-hdr-to-sdr-design.md`), with a fixed curve, and UHD subtitle and menu palettes (D6) go through the same conversion; HLG and a check on a real disc are left. | S–M | needs a disc |
| **A reference player:** a hardware player with an HDMI capture card and remote control from the Mac, to settle the audit's leads and timings on test discs burned to BD-RE. | M | owner's purchase; HDCP may block capture |

## Now: housekeeping

Short tasks that unblock or protect what is already deployed.

| Item | Size | Notes |
| --- | --- | --- |
| **Owner set-up still pending:** the first real "Find fansubs" run on a title. | S | owner |
| **HDR overlay brightness by eye:** subtitles and menus over HDR video now go through WebGPU in extended range at a gain of 2.03 (graphics white over a 100 cd/m² SDR white, an assumption). Look at disc-hdr's subtitle on the iPhone and in Chrome on Windows with HDR on, try `?hdrgain=`, then keep the default, change it, or ask for a setting. | S | needs a device, owner's call |
| **Device check of the tools' touch timing:** `tools/devices/tap.ts` (settle, hold, check where each touch landed) has not run on an iPhone yet. Run it at the next device gate. | S | needs a device |

## Next: finish what was planned

| Item | Size | Notes |
| --- | --- | --- |
| **Playlist ends:** a playlist ends 100 ms after its last picture, so a still at the end can end early; picking a PG stream re-reads the playlist, which shows the next picture of a slideshow early. | S–M | needs a disc |
| **Device coverage:** iPad over the NAS, real Android Chrome (HEVC, USB OTG), the iPhone row of the probe table, Blob slicing over 4 GiB on iOS, long press on real hardware, and the alphabet bar on a later iOS build. | M | needs a device |
| **A friend abroad over WebRTC.** The route has only been measured through a VPN. Record a real friend's throughput and start-up time. | S | needs a person |
| **DVDs on real discs:** play the owner's DVD series and a few bonus DVDs from the NAS, menus included, and check the VM's type 5 and 6 compares and the menu fallback on them (known issues). | S–M | needs the owner's discs |
| **Picture-in-picture, what is left** (picture and sound are built, spec `2026-12-03-secondary-video-design.md`; waiting for a check on the owner's discs): whether a "secondary audio" setting and a lowered film sound are wanted as on players, a change of secondary audio without the brief refill, PiP subtitles, and the secondary streams at a quality level. | M | owner's call |
| **The BD-J library's open cases:** 8 discs that fail in native libbluray too (a check by hand on the device) and 5 unconfirmed discs (3 that likely need their 3.5 GB menu clip copied, 1 too large to copy, 1 with a long opening video before the menu). | M | |

## Later: bigger pieces

| Item | Size | Notes |
| --- | --- | --- |
| **BD-J start-up on iPhone and iPad** (they miss the 10 s cold-start target by 0.8 to 1.6 s; desktop has little margin on its 5 s bar). The JIT (stage 2 of 5c §4.7, spec `2026-11-24-bdj-jit-design.md`) is built but measured no faster on the Mac or the iPhone 17 Pro and is off (`?jit=1`); that iPhone opened BDJ_DISC_A in 6.3 s cold and 5.8 s warm on 2026-11-24, so recheck the device table (the iPad especially) with `tools/devices/gate.ts` first. Levers that fit a thin, cold start-up better: intrinsics for the JDK's jar-manifest path, or keeping the booted JVM between BD-J entries. A compact constant-pool form is the matching memory lever. | M | owner's call; re-measure the devices first |
| **Field rate on an iPhone:** 1080i (VC-1 first) steps down to frame rate in some stretches of video. Decoding, the shaders, the canvas hand-offs and the page's main thread are all ruled out (known issues); the rest is inside WebKit's GPU side. Parked until a Safari release or a newer phone changes it. | M | parked |
| **Element path start in WebKit,** which begins about 33 ms behind the sound. | S | owner's call |
| **Encoders beyond Intel QSV** (NVENC, AMD VAAPI) for self-hosters. The self-hosting spec puts this last, after everything else. | L | |
| **Quality-level ideas:** pre-encode while the GPU is idle, re-encode audio, and an "auto" level that labels itself. Its known gaps (the disc's PSR1 audio choice at a level, the `primaryAudioChange` UO mask, the BD-J still timer restarting on a switch) are closed. | L | |
| **Per-person shelves,** and hiding titles from a person. | M | |
| **ASS fidelity, what is left:** HarfBuzz's vertical forms (`vert`, `vkna`) for `@` fonts, `\be` on a run whose shape changes every frame (drawn on the GPU as a Gaussian), and the libass extension `Encoding: -1` (bidi and shaping across style runs). `\be`, BorderStyle 4, legacy `Effect` and the turn of vertical `@font` glyphs were ported on 2026-11-24 (spec `docs/superpowers/specs/2026-11-24-ass-fidelity-design.md`); line breaking already matches libass for ASS scripts; FreeType's auto-hinter is not planned (below). | M | |
| **Shader gaps:** a Lanczos final scaler, linear-light PREKERNEL, the `COMPUTE` and `TEXTURE` directives, an early probe for `unavailable`, and hand-made sets. | M | |
| **Picture in Picture, next steps** (first slice built 2026-11-24, spec `2026-11-24-iphone-fullscreen-pip-design.md`): PG subtitles and ASS signs in Picture in Picture (text files already show as plain text); a canvas capture for MPEG-2, VC-1 and encodes; whether Auto should take the element path on phones so the first tap always enters; the 10 s media offset shown on the system player's clock. | M | owner's call |
| **A slimmer server image.** It is about 730 MB unpacked, most of it libraries Debian's `ffmpeg` pulls in that the levels never use. A build of our own with only the QSV and x264 parts would cut it. | M | |
| **JVM gaps,** each taken up when a disc needs it: JPEG decoding in Java, JSSE, annotation reflection, weak and soft references, finalizers, `SecureRandom` entropy, the verifier and access checks. Also libbluray deviations: one JVM per BD-J entry, and the HDMV navigator dropped rather than suspended. | S–M each | needs a disc |
| **DVD in the encoder:** read a DVD title's cells (the engine's DVD pipeline already reads them) so `seikou-encode` cuts DVD series into episodes for the Encodes library. | M–L | |
| **Fansubs and Anime Tosho search for DVD titles:** the fansub routes and service take Blu-ray playlist ids only; give them DVD titles (`T<nn>`) and the IFOs' audio. | M | |
| **DVD angles, button groups and highlight times:** play a multi-angle title's other angles, pick the button group for the picture's display mode, and follow a button's highlight start and end. None is in the owner's library yet. | M | needs a disc |
| **Browser reports:** `tools/browser-repros/` holds pages for Safari's Web Audio delay after a stall and its video frame callback times; a third, for the iPhone's GPU-process stalls behind the field-rate drops, is not built. Filing each at bugs.webkit.org is the owner's call. | S | needs a device; owner's call |
| **Headphone surround:** a binaural downmix of 5.1 and 7.1 for headphones, at the mix point in `AudioWriter`. Night mode (spec `2026-12-03-night-mode-design.md`) is built with one fixed tuning, waiting for the owner's check by ear; the streams' own compression data is the audit's E6. | M | design first |
| **3D Blu-ray:** both views decoded (MVC; `edge264-mvc`, BSD-3-Clause, builds to WebAssembly; FFmpeg's MVC decoding is not merged), the playlist's 3D tables and per-frame subtitle offsets, shown side by side for glasses and projectors or in a headset through WebXR. The first step is a decoder speed test at 1080p. | L | needs a disc; speed test first |
| **Other formats:** SACD images (DSD to PCM; the owner has an image, next after HD DVD) and unencrypted Digital Cinema Packages (JPEG 2000 in MXF; a JPEG 2000 speed test first). HD DVD's first stage is built (spec `2026-12-03-hd-dvd-design.md`). | L each | needs samples |
| **Video CD, stage two: playback control.** A Video CD 2.0 or Super Video CD's own menus are play lists and selection lists in `VCD/PSD.VCD` (numbered choices, timeouts, loops, still-picture segments in `SEGMENT`). It needs a disc that has them first: none measured does, and the format notes record nothing about the file. The track list stands in until then. | M | needs a disc; design first |
| **Video CD, what stage one leaves:** a real Super Video CD (its chapters, the search index `SEARCH.DAT`, `TRACKS.SVD`, and its subtitle streams are not read, and the test image rests on assumptions), a PAL disc and a Video CD 2.0 played end to end, a copied `MPEGAV` folder from a real disc, images without a cue sheet, quality levels and buffer-first on the NAS, and a film on two discs played as one. First stage is built (spec `2026-12-03-vcd-svcd-design.md`). | S–M each | needs samples for most |
| **HD DVD, stage two: the disc's menus.** An HD DVD's menus are applications (`ADV_OBJ/*.aca`: XML markup with ECMAScript, the HDi runtime). Read both of the owner's discs' applications first, then design: the title list stands in until then. With it come the first-play title, what a title does when it ends (`onEnd`), and the picture-in-picture video (stream `0xFD` extension `0x56`) and secondary audio a disc's application turns on. | L | design first |
| **HD DVD, what stage one leaves:** quality levels on the NAS (it serves Original only), deinterlacing and channel labels (the playlist gives no scan type, frame rate or channel count; they would come from the streams), standard content discs (DVD-style navigation in `HVDVD_TS`), audio codecs other than Dolby's on a real disc (TrueHD and DTS are read from FFmpeg's stream ids, untried; DTS-HD and LPCM are not played), fansubs, and the encoder. | S–M each | needs a disc for most |
| **HDMV resume, what is left:** a resume puts back the registers and the program's position (2026-12-02), but the pop-up menu comes back closed and a menu that stays on screen comes back with its buttons in their default state (the IG page and button state are not saved); BD-J discs resume at the playlist with BD-J off (known issues). | M | |

## Not planned

- **AACS, BD+ and CSS decryption.** Seikou plays decrypted folders only; this would need legal review first.
- **Background audio on iOS.**
- **FreeType's auto-hinter for ASS.** About 1 px across a short title, in fonts without TrueType hinting only, for a port of FreeType's `autofit` run on outlines the browser never hands over (known issues).
