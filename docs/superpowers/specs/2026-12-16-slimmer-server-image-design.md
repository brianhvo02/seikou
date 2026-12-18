# A slimmer server image

Status: the owner chose the two cheap changes on 2026-12-16 (question 1's option (c), approach A with CI's layer cache);
built as below. The self-built ffmpeg (approach C, sections 7 to 10) is recorded as an option not taken.

## As built

**What changed.**

- `server/Dockerfile`: the final image starts from `debian:trixie-slim` (pinned by digest) and copies only Node's
  binary out of the pinned `node:24-trixie-slim`, so npm, corepack, yarn and Node's headers are gone; the `node` user
  and group are made with uid and gid 1000 as the Node image makes them. The ffmpeg `apt-get install` line is the same,
  and in the same `RUN` it purges `mesa-libgallium`, `libllvm19` and `libz3-4` with `dpkg --purge --force-depends`
  (they are hard dependencies of ffmpeg's SDL2 and libGL, so `--no-install-recommends` can't leave them out).
  `libgbm1` stays: ffmpeg links `libgbm.so.1` through SDL2, and that library needs only libdrm and expat; Gallium is
  loaded only by Mesa's GBM and GL backends (`gbm/dri_gbm.so`, `dri/*_dri.so`, `libGLX_mesa`) when a program opens a GBM
  device or a GL context, which no server command does. The `RUN` fails the build if the three packages aren't there to
  remove (a renamed package would otherwise save nothing silently) and if `ldd` finds anything missing for ffmpeg,
  ffprobe, the iHD driver, the oneVPL runtime and dispatcher, `enctools.so` or `libva-drm`; the next `RUN` does the same
  for Node.
- Layer order: the `apt-get` layer comes straight after `FROM`, then Node, the user, the small files, and the server
  bundle last. The `SEIKOU_VERSION` and `SEIKOU_COMMIT` build arguments are declared after the last `RUN`, because a
  build argument in scope is part of every later `RUN`'s cache key (measured: declared earlier, the `mkdir /data` layer
  got a new digest every build). A commit that changes only the server changes one layer of about 0.7 MB compressed.
- CI (`ci.yml`'s beta publish and `release.yml`'s stable publish): `docker/setup-buildx-action` (the default docker
  driver can't export a cache) and one registry cache, `ghcr.io/brianhvo02/bluray-server:buildcache` (`mode=max`,
  `ignore-error=true`), read and written by both, so `beta` and `latest` built from the same Dockerfile share the ffmpeg
  layer. `provenance: false` keeps the published image a plain manifest, as before. The jobs' existing `packages: write`
  covers the cache; no new secret.
- The deliberate refresh: `ARG PACKAGES_REFRESHED=2026-12-16` above the `apt-get` line, echoed by it. The layer is
  rebuilt (with Debian's current packages, security updates included) only when that date is bumped (by a release, which sets it to its
  day, or by hand), when the base digest changes, or when the line itself changes. CI never passes the argument. So
  Debian's ffmpeg updates now arrive with each release, or sooner when someone bumps the date, where before they
  arrived with every publish. A weekly no-cache build was the alternative; it would hand self-hosters a new 122 MB layer every week
  whether anything changed or not.
- `server/deploy/IMAGE-NOTICE` names the new base, Node's binary and the three removed packages.

**Sizes** (measured on the Mac, linux/amd64, ffmpeg 7.1.6-0+deb13u1, which Debian shipped by the time of the build):

| | Before (`bluray-server:14f8d2ee`) | After |
|---|---|---|
| Unpacked (`du -sxk /` in the container) | 746,000 KiB (764 MB) | 517,928 KiB (530 MB) |
| Compressed layers (what a first pull downloads) | 274.1 MB | 200.0 MB: base 29.8, apt 122.4, Node 46.1, the rest 1.7 |
| `docker save \| gzip` (the old deploy's stream) | 268.5 MB | 198.2 MB |
| An update that changes only the server | about 192 MB | about 0.7 MB |

Less than the draft's 545 MB estimate because npm and the headers went too. `xkb-data`, `shared-mime-info` and the
fonts (about 16 MB) stay: they are ordinary dependencies, and deleting their files would make `dpkg` lie for little.

**Verified here.**

- The cache keeps the digest: three builds in a fresh `docker-container` builder each time (cache pruned between),
  the first writing a local cache and the next two reading it, each with a different server bundle and build
  arguments. Every layer but the bundle's had the same digest in all three (the ffmpeg layer 122,350,347 bytes); only
  the bundle's layer differed. Builds without the cache gave the ffmpeg layer a new digest each time (three different
  digests that day), which is why it must come from the cache and not be rebuilt.
- In the image: `ffmpeg -version`, `ffprobe -version` (7.1.6), `h264_qsv`, `hevc_qsv` and `libx264` listed. `ldd -r`
  (missing libraries and undefined symbols) clean for ffmpeg, ffprobe, Node, `iHD_drv_video.so`, `libmfx-gen.so.1.2`,
  `enctools.so`, `libvpl`, `libva`, `libva-drm`, `libdrm`, `libigdgmm` and `libgbm`. Of every shared object in the
  image, three now miss a library: `gbm/dri_gbm.so` and `libGLX_mesa.so.0` (Gallium) and libcaca's GL plugin (GLU and
  GLUT, missing in the old image too); `LD_DEBUG=files` shows ffmpeg loads none of them. The QSV self-test's command
  line, with no GPU, fails exactly as in the old image (`Device creation failed: -22`), and so does `-init_hw_device
  qsv=hw`.
- The server's own tests that spawn ffmpeg and ffprobe, run on the Mac with `ffmpeg` and `ffprobe` on the path being
  the image's (a wrapper running them in the container, the worktree mounted at its own path) and `CI=1` so none skip:
  the fansub decoder, disc audio and alignment, the fansub service and routes, the level service, encoder and
  self-test with libx264, and the disc routes' levels: 9 files, 225 tests passed.
- The container started with `LEVELS_BACKEND=x264` over `fixtures/synthetic`: `quality levels: x264, H.264 only
  (libx264 self-test passed …)`, health answers. With the default backend and no GPU: `quality levels: off; no
  /dev/dri/renderD128 …`, as before. `node` runs with no entrypoint script, as `deploy.sh --owner-code` needs.

**The owner's deploy sends only the layers the NAS lacks** (asked for after the two changes, built the same day;
question 4's option (c)). `deploy.sh` used to send `docker save | gzip` of the whole image every time (268 MB; 35
minutes on a slow link). `server/deploy/ship-image.sh` now does it:

- `docker save` writes an OCI layout: index files and content-addressed blobs (`blobs/sha256/<digest>`). The NAS keeps
  the blobs of the image it was last sent in `~/bluray-server/image-blobs` (beside the compose files; `.env` and
  `compose.override.yaml` are never touched). Each deploy asks the NAS which blobs it holds (checking each one's
  SHA-256 against its name and dropping any that fail), sends the missing ones and the index files as one gzipped tar
  over the same `ssh` host, and the NAS checks every received blob's SHA-256 before keeping it. It then puts the
  layout back together (hard links) and pipes it to `docker load`, and drops the blobs no longer used. The NAS loads
  the very tar the whole-image path would send, so the result is the same image whatever its Docker's image store.
  It prints how many blobs the NAS held, and how many MB it sends.
- Nothing runs on the NAS but `sh`, `tar`, `gzip`, `sha256sum`, `base64` and `docker`; no registry, no service, nothing
  left running. A transfer that breaks keeps the blobs that arrived whole, and says to run the deploy again, which
  sends only the rest. It falls back to the whole image, saying why, when the Mac's `docker save` doesn't write an OCI
  layout, when the NAS lacks one of those tools, or when `docker load` refuses the reassembled layout.
- The first deploy with it sends the whole image (about 198 MB): the store starts empty, and this change gives the
  image new layers anyway. From then on the ffmpeg layer comes from the Mac's own build cache, so a deploy that changes
  only the server sends about 0.7 MB. Pruning the Mac's build cache rebuilds that layer with a new digest, and the next
  deploy sends it again.
- Verified on the Mac, with four Docker 29.10.2 daemons in docker-in-docker containers standing in for the NAS (two
  with the classic overlay2 store, two with the containerd store) and an `ssh` stand-in that runs the command in
  them: the whole-image path into one of each pair and `ship-image.sh` into the other, a first deploy into an empty
  NAS (18 blobs, 198.2 MB sent) and then an image with another server bundle (6 blobs, 0.7 MB sent). Image IDs of both
  tags matched between the two paths on each store. A link cut after 300 kB failed with the message above; the rerun
  found 17 of 18 blobs and sent one. A held blob damaged on purpose was dropped by the check and sent again (46 MB).
  A NAS without `sha256sum` got the whole image, with the reason printed, and the same image ID; a host that can't be
  reached stops the deploy instead of falling back. Not tested: the fall-back for a refused load (a branch on an exit
  status).

**Left to the owner.**

- Quick Sync on the NAS's GPU, after the next deploy: the start line must read `quality levels: qsv (h264_qsv and
  hevc_qsv Main10 self-tests passed …)`, then `npx tsx scripts/verify-level.ts` with `--pick h264`, `--pick mpeg2`,
  `--pick vc1` and `--pick uhd` (section 7.3's last item). Nothing here could load the iHD driver or the oneVPL runtime
  against a GPU; `ldd` says they have every library they link, but what they `dlopen` on a real device is seen only
  there. The ffmpeg is also a point release newer (7.1.6 against 7.1.5), the same 7.1 whose QSV PTS behaviour the
  levels correct for. Roll-back is section 8's.
- The first CI publishes: the first one after this lands rebuilds everything once (the cache is empty), and from the
  second on `docker buildx imagetools inspect` of `beta` and of the next `latest` should show the same ffmpeg layer
  digest. If GHCR ever refuses the cache, the publish still succeeds (`ignore-error`) and the layer is rebuilt as
  before.
- The first real deploy with `ship-image.sh`: only it can confirm the NAS's own Docker, shell and tools (it falls back
  to the whole image if they don't fit, and says so), the speed over the real link, and that the second deploy sends
  about 1 MB.
- When `PACKAGES_REFRESHED` is bumped (the owner, 2026-12-16): by `npm run release` on every release, to the release's
  day (`refreshPackages` in `scripts/release-lib.ts`), so nobody has to remember; by hand between releases for a
  Debian security update to ffmpeg or the driver that cannot wait.

## 1. Intent

The NAS server's image (`ghcr.io/brianhvo02/bluray-server`, built from `server/Dockerfile`) is about 764 MB unpacked.
The server itself is 6 MB of it. Two thirds of the rest is one `apt-get install` of Debian 13's `ffmpeg`, the Intel
media driver and the oneVPL runtime, and most of what that line installs is never loaded by any command the server
runs: Debian's ffmpeg is built for a desktop (SDL, PulseAudio, X11, Vulkan, OpenGL, speech synthesis, dozens of
codecs), and its libraries pull in Mesa and LLVM.

Who pays for the size:

- **The owner's deploy.** `server/deploy/deploy.sh` ships the whole image every time: `docker save | gzip | ssh … docker
  load`, with no layer reuse. That stream is 268 MB for every deploy, however small the change (measured). Over
  Tailscale from the Mac that is most of a deploy's wall time.
- **Self-hosters' pulls.** A first pull downloads 274 MB of compressed layers (measured from the registry's manifest
  of `latest`). Every later update downloads about 192 MB, not the 2 MB of server that changed: CI builds without a
  layer cache, so each published image carries a freshly installed ffmpeg layer (189.7 MB compressed) with a new
  digest, even when no package changed. The `latest` and `beta` images published from different commits have ffmpeg
  layers of 189,700,968 and 189,700,592 bytes.
- **The NAS's disk**, a little: each kept tag of the owner's deploys holds its own copy of that layer.

This document proposes building ffmpeg ourselves, from Debian's own source package, with only the parts the server
uses, and keeping that layer stable across releases.

## 2. Goals, non-goals, anti-goals

**Goals**

1. The image at **under 350 MB unpacked and under 120 MB compressed** (from 764 MB and 274 MB), with every ffmpeg and
   ffprobe command line the server builds working as it does today (section 3.1).
2. An update that changes only the server downloads only the server's layers (a few MB), for self-hosters and, where
   the owner chooses, for the owner's deploy.
3. A check in CI that the image's ffmpeg has every component the server's command lines name, and that each command
   line runs inside the image against the synthetic discs, so a missing component is caught before a release rather
   than on someone's NAS.
4. The image stays publishable: its licence statement is as clear as today's and its source duties are met by what
   the repo and the release publish.

**Non-goals**

- Other CPU architectures. The image stays linux/amd64 (Quick Sync and Intel's driver are amd64).
- A GPU-agnostic encoder (NVENC, VAAPI on AMD). It stays a future milestone; nothing here makes it harder, and the
  build script is where its components would be added.
- Making Node's binary smaller. It is 127 MB, the largest single file in the slim image, and the server needs it as
  it is (the image drops only npm, corepack and the headers around it, section 4.6).
- Changing how the server spawns ffmpeg, its arguments, or the levels' outputs.

**Anti-goals**

- No non-free codec and no `--enable-nonfree`, ever: nothing that would stop the image being published.
- No loss of Quick Sync encoding on the owner's Intel NAS (H.264 and HEVC Main10 encode; MPEG-2, H.264, HEVC decode on
  the GPU; `scale_qsv` and `vpp_qsv` with deinterlacing and tone-mapping), and no change to the levels' pictures or PTS
  behaviour measured on 2026-10-27 (`docs/known-issues.md`).
- No change to what the server can read or play: every disc the levels and the fansub alignment take today still
  works, including VC-1 in software, interlaced sources and ISO images through a pipe.
- No ffmpeg version newer than Debian 13's as a side effect. The QSV filters' PTS rounding the encoder corrects for is
  ffmpeg 7.1's; a different major version is its own change with its own NAS check.

## 3. What the server asks of ffmpeg

### 3.1 Every invocation

Five places in `server/src` start ffmpeg or ffprobe, through `FFMPEG_PATH` and `FFPROBE_PATH` (`config.ts`; the image
sets `/usr/bin/ffmpeg` and `/usr/bin/ffprobe`). Nothing else in `server/src`, `packages/fansubs` or `packages/titles`
spawns a process.

1. **The encoder self-test at start** (`levels/backend-check.ts`): one second of `-f lavfi -i testsrc` to `-f null`,
   through `h264_qsv` (after `-init_hw_device vaapi=va:/dev/dri/renderD128 -init_hw_device qsv=hw@va`,
   `format=nv12,hwupload`) and `hevc_qsv -profile:v main10` (`format=p010le,hwupload`), or `libx264 -preset
   veryfast` for the x264 backend.
2. **The levels' encoder, Quick Sync** (`levels/encoder.ts`, `qsvBackend`): input `subfile,,start,…,end,…,,:<clip>`
   or `pipe:0` (an ISO's extents); `-hwaccel qsv -hwaccel_output_format qsv` with `h264_qsv`, `hevc_qsv` or
   `mpeg2_qsv` as the decoder, or VC-1 decoded in software (`-c:v vc1`) and uploaded (`format=nv12,hwupload`); then
   `scale_qsv` or `vpp_qsv` (deinterlace, scale, `format=p010` or `nv12`, `tonemap=1`); `h264_qsv` or `hevc_qsv`
   (Main10 for HDR) with forced IDRs; out `-f mpegts pipe:1` with `-mpegts_copyts`.
3. **The levels' encoder, x264** (`x264Backend`, development and CI): software decode, `bwdif=mode=send_frame` for
   interlaced sources, `scale`, `libx264 -preset veryfast -pix_fmt yuv420p`, the same output.
4. **The clip scan** (`probeScan`): ffprobe over `subfile` or `pipe:0`, `-read_intervals %+#120`, `-show_entries
   frame=pts,interlaced_frame,repeat_pict -of json`. Showing frames decodes them, in software: H.264, HEVC, MPEG-2 and
   VC-1.
5. **The fansubs' disc audio** (`fansubs/ffmpeg-decoder.ts`): `-f mpegts -i pipe:0 -map 0:#0x<pid>` (or `-f ac3` for
   the AC-3 substream the demuxer takes out of a TrueHD stream), `-ac 1 -ar 16000 -f s16le pipe:1`. The audio is the
   playlist's first stream, so any Blu-ray primary audio: LPCM, AC-3, E-AC-3, DTS and DTS-HD (core), TrueHD (as its
   AC-3 core); MPEG-1 Layer II on the odd disc.

### 3.2 The components

| Kind | Needed |
|---|---|
| Protocols | `file`, `pipe`, `subfile` |
| Demuxers | `mpegts` (reads 192-byte M2TS), `ac3`; input device `lavfi` (the self-test's `testsrc`) |
| Muxers | `mpegts`, `null`, `s16le` (`pcm_s16le`) |
| Video decoders | `h264`, `hevc`, `mpeg2video`, `mpeg1video`, `vc1`; `h264_qsv`, `hevc_qsv`, `mpeg2_qsv` (and `vc1_qsv`, unused since VC-1 went to software, kept for the decode test that names it) |
| Audio decoders | `pcm_bluray`, `ac3`, `eac3`, `dca`, `mp2` |
| Encoders | `h264_qsv`, `hevc_qsv`, `libx264`, `pcm_s16le`, `wrapped_avframe` (what `-f null` encodes to) |
| Parsers | `h264`, `hevc`, `mpegvideo`, `vc1`, `ac3`, `dca`, `mpegaudio` |
| Filters | `scale`, `scale_qsv`, `vpp_qsv`, `hwupload`, `format`, `bwdif`, `testsrc`; and the ones ffmpeg inserts itself: `null`, `anull`, `aresample`, `aformat`, `trim`, `atrim`, `copy` (the buffer sources and sinks are always built) |
| Hardware | `--enable-vaapi`, `--enable-libvpl`, `--enable-libdrm` (QSV on the VAAPI device) |
| External libraries | libx264 (GPL), libvpl (MIT), libva and libdrm (MIT) |
| Bitstream filters | none named; configure adds those the QSV decoders select (`h264_mp4toannexb`, `hevc_mp4toannexb`) |
| Not needed | network protocols, `libavdevice` beyond `lavfi`, `libpostproc`, `ffplay`, every other codec, format and filter |

## 4. Measurements

Measured on 2026-12-16 on the owner's Mac (Docker Desktop, linux/amd64 under emulation), on `bluray-server:14f8d2ee`,
the image `deploy.sh` built from this Dockerfile at 14f8d2ee that day, and on the registry's manifests of `latest`
and `beta`. "Measured" below means one of those; anything else is marked as an estimate.

### 4.1 The image today

| Layer | Unpacked | Compressed |
|---|---|---|
| Debian 13 base (`node:24-trixie-slim`) | 87.7 MB | 29.8 MB |
| Node 24.22.1 (binary 126.9 MB, npm 18.5 MB, headers 6.8 MB, corepack 0.8 MB) | 157 MB | 51.1 MB |
| The base image's own tools (`curl`, `gnupg`, then purged) | 7.4 MB | 1.7 MB |
| **The ffmpeg `apt-get install`** | **512 MB** | **189.7 MB** |
| The server (bundle, 7-Zip WASM, TheDiscDB index, notices) | 6.3 MB | 2.0 MB |
| Total | 771 MB (`du` inside: 746,000 KiB, 764 MB) | 274.1 MB |

The deploy's stream (`docker save` of the image, gzipped): 268.5 MB.

### 4.2 What the ffmpeg line installs

`apt-get install --no-install-recommends ca-certificates ffmpeg intel-media-va-driver-non-free libmfx-gen1.2` adds
212 packages, 508.7 MB installed (`dpkg-query` Installed-Size). The flag is already there; the packages come from hard
dependencies. ffmpeg is 7.1.5-0+deb13u1, configured with about 90 `--enable-lib…` options (SDL2, PulseAudio, JACK,
OpenAL, OpenGL, OpenCL, Vulkan through libplacebo, librsvg, flite, pocketsphinx, codec2, SVT-AV1, rav1e, aom, x265
and more).

- **ffmpeg's own link closure** (`ldd /usr/bin/ffmpeg`): 210 shared libraries, 222.7 MB, of which 201.8 MB come from
  packages this line added and 20.8 MB (libc, libstdc++, OpenSSL and the like) were already in the base. ffprobe links
  the same set. The largest: libavcodec 16.5 MB, libx265 16.5 MB, libcodec2 16.5 MB, libavfilter 14.1 MB, five flite
  voices 17.6 MB, libplacebo 9.2 MB, SVT-AV1 7.8 MB, LAPACK 7.4 MB, librsvg 6.1 MB, libaom 5.5 MB. Every one of the
  210 is loaded at each start of ffmpeg, though the server's commands use about ten of them.
- **Not in the closure: 278.6 MB.** `libllvm19` 126.7 MB, `mesa-libgallium` 41.6 MB and `libz3-4` 27.1 MB come in by
  one chain (`libgbm1` → `mesa-libgallium` → `libllvm19` → `libz3-4`; Mesa's GBM loads its Gallium driver at run time,
  and no server command opens a GBM device). With those three deleted in a container, the x264 self-test and the clip
  scan's ffprobe still ran (measured). Also: the Intel media driver 40.5 MB, the oneVPL GPU runtime 8.5 MB, `xkb-data`
  6.9 MB, `shared-mime-info` 5.1 MB, fonts 3.6 MB, the `openssl` tool 2.5 MB, the ffmpeg binaries 2.7 MB.

### 4.3 What Quick Sync needs

| Package | Version | Size | Loaded by |
|---|---|---|---|
| `intel-media-va-driver-non-free` (`iHD_drv_video.so`) | 25.2.3+ds1-1 | 41.4 MB | libva, at run time |
| `libmfx-gen1.2` (oneVPL GPU runtime, with `enctools.so`) | 25.1.4-1 | 8.7 MB | libvpl, at run time |
| `libvpl2` (oneVPL dispatcher) | 2.14.0-1+b1 | 0.4 MB | ffmpeg |
| `libigdgmm12` (Intel's memory manager) | 22.7.2+ds1-1 | 0.9 MB | the iHD driver |
| `libva2`, `libva-drm2`, `libdrm2` | 2.22.0-3 | 0.4 MB | ffmpeg |

About 52 MB in all, and none of it can go: the driver is what Quick Sync is. Its only dependency beyond ffmpeg's is
`libigdgmm12`. The driver and runtime are built against glibc.

### 4.4 A minimal ffmpeg

A spike image was started with the build stages of section 7.1: Debian's ffmpeg source package configured with
section 3.2's components only, and a final stage on today's `node:24-trixie-slim` base with Debian's binary packages
for the rest. Its final stage
completed and was measured; the ffmpeg build stage did not finish. Debian's mirror delivered at about 100 to 300 KB/s
to this Mac that day, and the build stage's tools (`build-essential`, `libva-dev` and the rest: 121 packages, 142 MB
to download, 567 MB installed, because `libva-dev` pulls in Mesa) had not finished downloading after 18 minutes, with
the compile still to come under amd64 emulation. It was stopped there, inside the 30-minute bound set for the spike,
so the ffmpeg binaries' sizes below are estimates.

- **Measured:** the runtime packages Quick Sync and libx264 need, installed with `--no-install-recommends` on the
  pinned base (`ca-certificates libva2 libva-drm2 libdrm2 libvpl2 libmfx-gen1.2 intel-media-va-driver-non-free
  libx264-164`): 11 new packages, 14.4 MB to download, **56.9 MB installed**, against the 508.7 MB of today's line.
- **Estimated:** a stripped, statically linked `ffmpeg` and `ffprobe` with only those components, about 20 MB for
  the two. Debian's whole `libavcodec`, with every codec in it, is 16.5 MB; the server's dozen decoders and three
  encoders are a small part of it, but each static binary carries its own copy of the libraries it uses. Linked
  shared instead, the two binaries and their libraries would be about 10 MB (estimate).
- **The build's cost** (estimate): a few minutes of compiling on a CI runner for a configuration this small, plus
  the build tools' download; both are paid once per pin with the cache of section 7.2.

### 4.5 Other ffmpeg builds

- **CI's static build** (`.github/actions/setup-ffmpeg`: John Van Sickle's 6.0.1 amd64 static, pinned by SHA-256).
  Its host could not be reached from this Mac today, so it was not inspected. From its published notes (not checked
  here): GPL version 3 (`--enable-version3`, with libx264, x265 and many more), fully static, with no VAAPI or oneVPL,
  and ffmpeg 6.0, not 7.1. It cannot drive Quick Sync, and it would change the major version. Not usable.
- **jellyfin-ffmpeg** (the image until 2026-10-27): has Quick Sync, but links libfdk-aac, which made the image not
  redistributable (`docs/known-issues.md`). Not usable.
- **BtbN's FFmpeg-Builds** (from memory, not checked here): GPL and LGPL variants for linux64 with VAAPI and oneVPL,
  mostly static, about 100 MB or more for ffmpeg and ffprobe with everything enabled, built from FFmpeg's own release
  branches, not Debian's. Smaller than Debian's set, larger than a minimal build, and its security updates are another
  project's cadence.

### 4.6 Bases

- `node:24-trixie-slim` is 252 MB before ffmpeg (measured). Node's binary is 127 MB of it.
- npm, corepack and Node's headers are 26 MB (measured) the server never runs. Deleting them in a later layer saves
  nothing, because the base's layer still carries them; they go only if the final stage starts from
  `debian:trixie-slim` (the same Debian the Node image is built on, pinned by digest) and copies Node's binary out of
  the pinned Node image. Base then: 87.7 MB plus Node's 126.9 MB binary, about 215 MB (from measured sizes).
- A distroless Node base (`gcr.io/distroless/nodejs24-debian13`, if published for Debian 13; not checked) would save
  roughly the 88 MB Debian base less the 20 to 25 MB of glibc and certificates it keeps (estimate: about 65 MB), at the
  cost of a shell: `deploy.sh --owner-code` and `--nas-id` use `docker exec … node server.mjs`, which still works,
  but nobody could open a shell in the container to look at a problem.
- Alpine (`node:24-alpine`) would mean musl. Alpine packages Intel's media driver and the oneVPL runtime for musl, so
  it can work, but every piece the owner checked on the NAS (the driver, the runtime, ffmpeg's QSV filters' PTS
  behaviour, the tone-mapped pixels) would be a different build, and Node on musl is a different build too. Savings
  are about the same as distroless (estimate). Not worth the re-verification.

## 5. Constraints

### 5.1 Licences

What decides an ffmpeg binary's licence is its configure line. `--enable-gpl` makes it GPL-2.0-or-later and is needed
for any GPL library (libx264 among them). `--enable-version3` makes it (L)GPL version 3 and is needed only for
Apache-2.0 or LGPLv3 libraries; nothing in section 3.2 needs it. `--enable-nonfree` makes it unredistributable and
is never passed. Without `--enable-gpl` and without GPL libraries, the build is LGPL-2.1-or-later. libvpl, libva and
libdrm are MIT; Intel's driver and runtime are MIT (Expat) with BSD-3-Clause parts, as `server/deploy/IMAGE-NOTICE`
says today. configure prints the result (`License: GPL version 2 or later`); the build fails unless it reads exactly
the expected line.

- **Today:** Debian's ffmpeg is GPL-2.0-or-later (it links libx264 and libx265); IMAGE-NOTICE and `server/NOTICE`
  say so.
- **After, with libx264:** still GPL-2.0-or-later, only through libx264. The image's licence statement does not
  change in kind; IMAGE-NOTICE's ffmpeg entry names the build instead of Debian's package.
- **After, without libx264:** LGPL-2.1-or-later. The image would have no GPL program at all (Intel's driver is MIT).
  The cost is the x264 backend: CI's NAS end-to-end tests do not need it in the image (they run the server on the
  host with CI's own ffmpeg), but the image smoke in section 7 does, and so does a self-hoster without an Intel GPU who
  sets `LEVELS_BACKEND=x264`, which the guide calls a development backend. Section 10, question 2.

**Source duties.** Today the image ships Debian's binary packages unchanged, and IMAGE-NOTICE's written offer points
at Debian's source packages of the installed versions. A binary we build ourselves is our distribution of our build:
the complete corresponding source is Debian's ffmpeg source package of the exact version, plus the configure line and
the script that ran it. The configure line and script are the Dockerfile in this public repository at the image's
commit (the image's `org.opencontainers.image.revision` label names it). The source package is on
snapshot.debian.org at a fixed URL per version, but relying on a third party's server alone is weaker under GPLv2's
section 3 than shipping or offering it ourselves. Two ways to meet it fully: put the source package's three files
(about 11 MB, estimate) in the image under `/usr/src/ffmpeg/`, or attach them to each GitHub release. Section 10,
question 3. libx264 stays Debian's binary package, so its offer is as today.

### 5.2 Security updates

Today a rebuild installs whatever Debian 13 currently ships, so Debian's security updates to ffmpeg and its 210
libraries arrive with the next image, without anyone doing anything. That is a real property, and the design keeps
most of it:

- The minimal ffmpeg is built from **Debian's own source package** (`apt-get source ffmpeg` from trixie and
  trixie-security), so a Debian security update to ffmpeg is the same source change to ours. What changes is when it
  arrives: the version is pinned in the Dockerfile so the layer can be cached (goal 2), and so it arrives when the pin
  is bumped. A scheduled CI job compares the pin with Debian's current `ffmpeg` version once a day and fails, which
  mails the owner, when they differ. The bump is a one-line change. How often that happens was not measured here: the
  installed version, 7.1.5-0+deb13u1, is the first point update of trixie's ffmpeg, and the builder counts the
  updates in Debian's changelog before the owner answers question 1.
- The runtime packages (Intel's driver, the oneVPL runtime, libva, libdrm, libx264) stay Debian binary packages,
  updated on any rebuild of their layer; the same daily job compares their versions.
- A minimal build is also a smaller attack surface: two demuxers, a dozen decoders and no network protocols, against
  Debian's hundreds of formats and every network protocol. The server feeds ffmpeg the owner's own discs, so the risk
  is low either way.

The honest cost: a pinned version means a fixed ffmpeg CVE waits for a bump and a release (a patch release is fine),
where today it would wait only for the next release. With the daily check the difference is the owner's reaction
time.

### 5.3 Reproducibility and pinning

The base is pinned by digest today and stays so. The ffmpeg source is pinned by Debian version, and `apt-get source`
checks the `.dsc`'s signature and the files' hashes against Debian's archive. Debian removes superseded versions from
the archive, so the build fetches the pinned version from snapshot.debian.org when the archive has moved on. Runtime
packages are not pinned (as today); pinning them is possible through snapshot.debian.org but makes every Debian
update a hand bump, which is not worth it for MIT libraries the server barely touches.

### 5.4 The build

Building the minimal ffmpeg takes a few minutes on a CI runner plus its tools' download (estimate, section 4.4),
against a minute or so of `apt-get install` today. With the layer cached it is paid once per pin.

## 6. Approaches

| | Approach | Unpacked | Compressed | Trade-offs |
|---|---|---|---|---|
| A | Debian's ffmpeg as now, deleting LLVM, Gallium, Z3, `xkb-data`, `shared-mime-info` and npm in the same `RUN` | about 545 MB (estimate from measured sizes) | about 210 MB (estimate) | Small change; dpkg's database then lies about installed files, and the next Debian change to the dependency chain can break it silently. Still 210 libraries loaded by each ffmpeg. |
| B | Multi-stage: install Debian's ffmpeg in a build stage, copy ffmpeg, ffprobe, their `ldd` closure, the iHD driver, the oneVPL runtime and `libigdgmm` into a clean base | about 500 MB (estimate: 252 + 202 + 3 + 52) | about 190 MB (estimate) | Same binaries the owner checked. But the closure is fixed by Debian's configure line, so most of the 202 MB stays; and dlopened pieces (the driver, the runtime, `enctools.so`) must be listed by hand. |
| C | **Minimal ffmpeg from Debian's source package**, with section 3.2's components, in a build stage; Debian's binary packages for the driver, runtime, libva and libx264 | about 300 MB (estimate: 215 base + 56.9 measured runtime packages + about 20 ffmpeg + 6 server) | about 105 MB (estimate) | Smallest. Same ffmpeg version and Debian's patches. A version pin to bump by hand (section 5.2); a component list to keep in step with the server's command lines (section 7). |
| D | A third party's static build | 100 MB or more for ffmpeg alone (estimate) | | CI's build has no Quick Sync and is 6.0; jellyfin-ffmpeg links fdk-aac; others follow another project's patches and cadence. |
| E | Distroless or Alpine base | about 65 MB less than the same ffmpeg on Debian slim (estimate) | | Distroless loses the shell; Alpine changes libc under the driver and Node. Orthogonal to A to C. |

**Recommendation: C**, with the final stage on `debian:trixie-slim` and Node's binary copied from the pinned Node
image (section 4.6), and the ffmpeg layer cached in CI: about 300 MB unpacked and 105 MB compressed (estimates; the
runtime packages' 56.9 MB is measured). A and B keep the cost they were meant to cut; D cannot drive Quick Sync with a
redistributable licence; E is a further 65 MB for a real loss of debuggability or of what the owner has verified, and
can be taken up separately later.

## 7. Design

### 7.1 The Dockerfile

`server/Dockerfile` gains two stages before the final one.

1. **`ffmpeg-source`**: the pinned base with `deb-src` and `non-free` enabled; `ARG FFMPEG_DEBIAN_VERSION=7.1.5-0+deb13u1`;
   `apt-get source ffmpeg=$FFMPEG_DEBIAN_VERSION` (falling back to snapshot.debian.org for a version the archive has
   dropped), unpacked with Debian's patches applied.
2. **`ffmpeg-build`**: build tools plus `libva-dev`, `libdrm-dev`, `libvpl-dev`, `libx264-dev`; `./configure` with
   `--disable-everything --disable-autodetect --disable-network --disable-doc --disable-ffplay --disable-postproc
   --disable-shared --enable-static`, the hardware and library flags of section 3.2, and one `--enable-<kind>=<list>`
   per row of its table; a check that configure's licence line is the expected one; `make`; `strip`. The component
   lists live in one file beside the Dockerfile (`server/deploy/ffmpeg-components.txt`), which the smoke test (7.3)
   also reads, so the build and its test cannot drift apart.
3. **The final stage**: `debian:trixie-slim` pinned by digest; the `node` user and group with uid and gid 1000, as
   the Node image makes them (the `bluray-data` volume's files belong to that uid); `COPY --from=` the pinned Node
   image of `/usr/local/bin/node` only; `apt-get install --no-install-recommends ca-certificates libva2 libva-drm2
   libdrm2 libvpl2 libmfx-gen1.2 intel-media-va-driver-non-free libx264-164` in one `RUN` with the lists removed;
   `COPY --from=ffmpeg-build` of `ffmpeg` and `ffprobe` to `/usr/local/bin` (the paths in `FFMPEG_PATH` and
   `FFPROBE_PATH` change; compose files and `.env.example` don't name them). The rest as today. Node's own
   `docker-entrypoint.sh` is not needed: the image's `CMD` already runs `node /app/server.mjs`, and `deploy.sh`'s
   `docker exec bluray-server node server.mjs …` finds `node` on the path. Node's binary needs only glibc and
   libstdc++ from Debian (the builder confirms with `ldd`).

The libraries stay shared from Debian (libva, libdrm, libvpl, libx264): they are small, Intel's driver needs libva
shared anyway, and Debian updates them.

### 7.2 Layers that last

CI's two `docker/build-push-action` steps get a registry cache (`cache-from` and `cache-to` with
`type=registry,ref=ghcr.io/brianhvo02/bluray-server:buildcache,mode=max`). The ffmpeg stages depend only on the base
digest, the pin and the component file, so their layer is the same digest from release to release, and a self-hoster's
`docker compose pull` fetches only the server's layers. The final stage's `apt-get install` is cached the same way;
the daily check (section 5.2) also busts it when a runtime package's Debian version changes, by writing the versions
it checked into a build argument.

`deploy.sh` keeps shipping the whole image (`docker save`), now about 105 MB instead of 268 MB (estimate). Shipping
only changed layers would need a registry the NAS can reach or a script that compares layers over ssh; section 10,
question 4.

### 7.3 Testing

- **Component check, in CI on every image build:** run the built image and compare `ffmpeg -hide_banner -protocols`,
  `-demuxers`, `-muxers`, `-decoders`, `-encoders`, `-filters` and `-devices` with `ffmpeg-components.txt`; check
  `-hwaccels` lists `vaapi` and `qsv`; check `ffmpeg -L` says GPL version 2 or later (or LGPL, per question 2) and
  `-buildconf` has no `nonfree`.
- **Image smoke, in CI:** a script (`server/deploy/image-smoke.sh`) runs every invocation shape of section 3.1 inside
  the image against `fixtures/synthetic` mounted read-only, with the server's own argument builders: the x264 self-test;
  `probeScan` on H.264, HEVC, MPEG-2 (interlaced), VC-1 and HDR clips, both through `subfile` and through `pipe:0`;
  the x264 backend's encode of one interval of each, with `bwdif` on the interlaced one; the fansub decoder on each
  audio coding the synthetic discs carry (LPCM, AC-3, E-AC-3, DTS, TrueHD's AC-3 core). The QSV command lines can only
  be checked to parse: run with `-f lavfi` input and no device, they must fail on the missing device, not on an
  unknown option, encoder or filter.
- **The NAS end-to-end stand-in against the image:** `tests/e2e/nas-server.ts` runs the server on the host with
  `LEVELS_BACKEND=x264`. A second mode starts the built image instead (fixtures bound read-only, the stand-in's
  environment), so `npx playwright test tests/e2e/nas.spec.ts` plays a level that the image's ffmpeg encoded. It runs
  on Chromium in the image job, not on every project.
- **The server's unit tests** don't change: they inject `spawn`.
- **Quick Sync, the owner's step:** CI has no Intel GPU. After the deploy, the server's start line must read
  `quality levels: qsv (h264_qsv and hevc_qsv Main10 self-tests passed …)`. Then `scripts/verify-level.ts` against the
  NAS, as on 2026-10-27, with `--pick h264`, `--pick mpeg2` (deinterlacing), `--pick vc1` (software decode and upload)
  and `--pick uhd` (HDR at an HEVC Main10 level and tone-mapped to SDR at h264-1080), at `h264-1080` and `phone-720`.
  Every EP entry must land on an IDR, decode clean, and match the manifest's sizes. A tone-mapped frame compared with
  one from today's image should match within the 0.6% mean luma the jellyfin comparison used.

### 7.4 Notices and documents

- `server/deploy/IMAGE-NOTICE`: ffmpeg becomes "built from Debian 13's ffmpeg source package <version>, configured as
  in server/Dockerfile", with its licence and where its source is (question 3); Intel's driver and runtime as today;
  libx264 as a Debian package (if kept).
- `server/NOTICE`'s ffmpeg entry, `docs/self-hosting.md`'s licence paragraph and build line, CLAUDE.md's constraint
  sentence ("Debian 13's build with Intel's media driver and oneVPL") and the Dockerfile's comment, in the same
  change.
- `docs/known-issues.md`: the image-size entry is resolved; the roadmap row goes.
- `CHANGELOG.md`: "The server image is about <n> MB smaller, and updates download only what changed."

## 8. Roll-out and roll-back

1. The change lands on `main`; CI publishes `beta` and `beta-<sha>` after the component check and smoke pass.
2. The owner deploys it to the NAS with `npm run server:deploy` (the deploy builds locally, so it is the same
   Dockerfile, not the published bytes), reads the start line, and runs `verify-level` (7.3). Nothing about the NAS's
   `.env` or compose files changes.
3. A release publishes the stable tags; self-hosters get it with their next pull.

Roll-back: the previous image is still on the NAS under its commit tag (`bluray-server:<sha>`, kept by `docker load`).
`cd ~/bluray-server && BLURAY_IMAGE=bluray-server:<previous sha> docker compose <the same -f files> up -d` restores it
in seconds, with no data change: the image holds no state, and `/data` is the same volume. Self-hosters pin
`BLURAY_IMAGE` to the previous version tag. The transcode cache stays valid because the level version key
(`levels/level-version.ts`) does not depend on the ffmpeg build; if the owner's check finds pictures that differ, the
builder bumps that key so old segments are not mixed with new ones.

## 9. Left to the builder

- The exact component list after reading ffmpeg 7.1's configure dependencies (some selects pull in more), checked
  by the smoke rather than by reading.
- Whether `mpeg1video`, `mp2` and `vc1_qsv` stay (cheap; listed for discs that may need them).
- The snapshot.debian.org fallback's exact form, and the daily check's workflow.
- The second mode of the NAS stand-in, and which E2E tests it runs.
- Static libx264 (one file fewer) against Debian's shared package (security updates without a pin): shared unless
  question 2 drops it.

## 10. Questions for the owner

1. **Accept a hand-bumped ffmpeg version for a smaller image?** Options: (a) the design: Debian's source pinned,
   bumped by hand when the daily check fails, cost a one-line change and a patch release per Debian ffmpeg update;
   (b) unpinned: build from whatever Debian ships at each release, no bumps, but the ffmpeg layer is rebuilt every
   release (self-hosters download it again, about 10 MB compressed, estimate) and two releases' ffmpeg can differ
   without anyone having chosen it; (c) keep Debian's binary package and take approach A for about 545 MB.
   Recommendation: (a).
2. **Keep libx264 in the image?** Options: (a) keep it: the image stays GPL-2.0-or-later as today, the image smoke can
   encode, and self-hosters without Quick Sync keep `LEVELS_BACKEND=x264`, cost 2 MB; (b) drop it: the image's ffmpeg
   becomes LGPL-2.1-or-later and nothing in it is GPL, but the in-image encode test and the x264 fallback go.
   Recommendation: (a); the GPL statement is already there and costs nothing more.
3. **How to meet the source duty for our ffmpeg build?** Options: (a) the source package inside the image under
   `/usr/src/ffmpeg/`, about 11 MB unpacked, cost nothing to maintain; (b) attached to each GitHub release by the
   release workflow, cost a workflow step and the beta images have no release to attach to; (c) a written offer
   pointing at snapshot.debian.org and the repo, as today's notice does for Debian's packages, cost nothing but leans on
   a third party. Recommendation: (a): it is complete for every tag, beta included, and 11 MB is small against what
   this saves.
4. **Should the owner's deploy stop shipping the whole image?** Options: (a) as now, `docker save` of the whole image,
   about 105 MB per deploy after this change; (b) the NAS pulls `beta-<sha>` from GHCR once CI publishes it, cost the
   deploy waiting for CI and the NAS reaching GHCR, gain about 2 MB per deploy; (c) a script that sends only layers
   the NAS lacks, cost a new script to maintain. Recommendation: (a) for now; the change already cuts each deploy by
   about 60%, and (b) is worth it only if deploys stay slow.
