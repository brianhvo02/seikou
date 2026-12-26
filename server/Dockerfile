# syntax=docker/dockerfile:1.7
# Build context: server/ (after `npm run server:build`). See deploy/deploy.sh.

# Node's binary only: npm, corepack, yarn and Node's headers (26 MB) stay behind, because the server never runs them.
FROM node:24-trixie-slim@sha256:43b9ba1142b8dcf33fa8f922ca1be85714adc444e0586c7cf7726daaeabc1bea AS node

# The Debian 13 the Node image is built on, pinned.
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0

# Layer order matters: CI keeps this image's layers in a cache (.github/workflows/ci.yml and release.yml), so the
# ffmpeg layer below keeps its digest from one publish to the next and an update downloads only the layers after it.
# Nothing that changes per commit (build arguments, labels, copied files) may come before it.
#
# PACKAGES_REFRESHED is the deliberate refresh of that layer: the date its Debian packages were last installed fresh.
# A release sets it to its day (scripts/release.ts), so each release takes Debian's security updates to ffmpeg, the
# driver and their libraries; bump it by hand for an update that cannot wait. CI never passes it. A new base digest
# above refreshes the layer too.
ARG PACKAGES_REFRESHED=2026-12-26

# The quality levels' encoder (server/src/levels/), from Debian 13's own packages (see deploy/IMAGE-NOTICE): ffmpeg
# (a GPL build with libx264, libx265 and Quick Sync through oneVPL; no non-free codecs such as libfdk-aac, so the
# image can be redistributed), Intel's media driver (iHD; Debian's non-free section, because its GPU kernels ship as
# binaries, MIT-licensed and redistributable) and the oneVPL GPU runtime. ffmpeg runs only as a child process.
#
# Then the graphics chain ffmpeg's desktop dependencies drag in is removed (about 195 MB): libavdevice needs SDL2 and
# libGL, SDL2 needs libgbm1, and libgbm1 and Mesa's GL need mesa-libgallium, which needs libllvm19, which needs
# libz3-4. They are hard dependencies, so --no-install-recommends can't leave them out. libgbm1 stays (ffmpeg links
# libgbm.so.1, which needs only libdrm and expat); Gallium, LLVM and Z3 are loaded only by Mesa's GBM and GL backends
# (gbm/dri_gbm.so, dri/*_dri.so), when a program opens a GBM device or a GL context, which no command of the server's
# does. Quick Sync never loads them: the iHD driver needs libigdgmm and libstdc++, the oneVPL runtime libva-drm and
# libdrm. The ldd check after it fails the build if anything ffmpeg, ffprobe, Node, the driver or the runtime links at
# start is missing, and the package check fails it if Debian renames a package so that nothing would be removed. dpkg
# then records broken dependencies, so a later `apt-get install` in this image would ask for `apt-get -f install`
# first (which puts the three back); the image never runs apt.
RUN echo "Debian packages as of $PACKAGES_REFRESHED" \
 && sed -i 's/^Components: main$/Components: main non-free/' /etc/apt/sources.list.d/debian.sources \
 && apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates ffmpeg intel-media-va-driver-non-free libmfx-gen1.2 \
 && rm -rf /var/lib/apt/lists/* \
 && unused='mesa-libgallium libllvm19 libz3-4' \
 && dpkg-query -W $unused \
 && dpkg --purge --force-depends $unused \
 && ! ldd /usr/bin/ffmpeg /usr/bin/ffprobe /usr/lib/x86_64-linux-gnu/dri/iHD_drv_video.so \
        /usr/lib/x86_64-linux-gnu/libmfx-gen.so.1.2 /usr/lib/x86_64-linux-gnu/libmfx-gen/enctools.so \
        /usr/lib/x86_64-linux-gnu/libvpl.so.2 /usr/lib/x86_64-linux-gnu/libva-drm.so.2 | grep 'not found' \
 && ffmpeg -hide_banner -version | head -n 1

COPY --from=node /usr/local/bin/node /usr/local/bin/node
# The `node` user and group as the Node image makes them: the bluray-data volume's files belong to uid 1000.
RUN groupadd --gid 1000 node \
 && useradd --uid 1000 --gid node --shell /bin/bash --create-home node \
 && ! ldd /usr/local/bin/node | grep 'not found' \
 && node --version

ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/data \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe \
    LIBVA_DRIVER_NAME=iHD

WORKDIR /app
# 7-Zip's WASM build (LGPL + unRAR restriction, see NOTICE), read by the fansub archive code from next to the bundle.
COPY dist/7zz.wasm ./7zz.wasm
# TheDiscDB index (MIT, see NOTICE), read from env DISCDB_INDEX, default /app/data/discdb-index.json.
COPY data/discdb-index.json ./data/discdb-index.json
# The notices for what the image ships, TheDiscDB's MIT data and ffmpeg among them.
COPY NOTICE ./NOTICE
# The licence of every package bundled into server.mjs (written by build.mjs).
COPY dist/third-party-licenses.txt ./third-party-licenses.txt
# The notice for the GPL parts (ffmpeg, Intel's media driver) and where their sources are.
COPY deploy/IMAGE-NOTICE /usr/share/doc/bluray-server/NOTICE
# Created here so the named volume mounted on /data starts out owned by `node`.
RUN mkdir -p /data && chown node:node /data
# The build's version and commit (CI and deploy/deploy.sh pass them; the server itself reads its own from the bundle).
# Declared after every RUN: a build argument in scope is part of each later RUN's cache key, so one declared earlier
# would rebuild those layers on every commit.
ARG SEIKOU_VERSION=0.0.0
ARG SEIKOU_COMMIT=unknown
LABEL org.opencontainers.image.version=$SEIKOU_VERSION \
      org.opencontainers.image.revision=$SEIKOU_COMMIT

# The bundle last, as it changes with nearly every commit: the layers above keep their digests when only it changes.
COPY dist/server.mjs ./server.mjs

USER node
EXPOSE 8080
CMD ["node", "/app/server.mjs"]
