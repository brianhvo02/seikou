# Build environment for the libbluray trace harness. Pinned: ubuntu 24.04 by digest, apt by snapshot, libbluray by commit.
FROM ubuntu@sha256:534baea6a22c03a63003dbc8dbe78fe34bc0d7e595d9a9dc9834884ff530eb55

# The base image has no ca-certificates, which the https snapshot service needs: bootstrap that one package from the
# live archive, then switch apt to the snapshot (the one tools/bdj-trace uses) for everything else. FreeType is the
# build libbluray's BD-J harness links and packages/engine/wasm/freetype ports (2.13.2+dfsg-1ubuntu0.2); the harness
# links it statically, so its own static dependencies (zlib, libpng, bzip2, brotli) come with it.
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates \
 && echo 'APT::Snapshot "20261015T000000Z";' > /etc/apt/apt.conf.d/50snapshot \
 && apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends --allow-downgrades \
    build-essential meson ninja-build pkg-config git ca-certificates=20260601~24.04.1 python3 patch \
    libfreetype-dev=2.13.2+dfsg-1ubuntu0.2 libfreetype6=2.13.2+dfsg-1ubuntu0.2 \
    zlib1g-dev libpng-dev libbz2-dev libbrotli-dev \
 && rm -rf /var/lib/apt/lists/*

# libbluray at the commit Seikou ports from. This tree builds with meson (it has no autotools files);
# libudfread comes from the pinned submodule.
RUN git clone --quiet https://code.videolan.org/videolan/libbluray.git /src/libbluray \
 && cd /src/libbluray \
 && git checkout --quiet 448f896 \
 && git submodule update --init --quiet

COPY trace.patch /src/trace.patch
RUN cd /src/libbluray && patch -p1 < /src/trace.patch

# FreeType on, for TextST (textst_render.c); nothing the HDMV trace covers uses it.
RUN cd /src/libbluray \
 && meson setup build --buildtype=release --default-library=static -Dwrap_mode=nodownload \
      -Denable_tools=false -Denable_examples=false -Denable_devtools=false -Denable_docs=false \
      -Dbdj_jar=disabled -Dfreetype=enabled -Dfontconfig=disabled -Dlibxml2=disabled \
 && ninja -C build

COPY plane.h vm_trace.c textst_golden.c /src/
RUN cd /src/libbluray \
 && FT_LIBS="$(pkg-config --static --libs freetype2)" \
 && gcc -O1 -Wall -Wextra -Werror -static -I src /src/vm_trace.c -o /usr/local/bin/vm_trace \
      $(find build -name 'libbluray.a') $(find build -name 'libudfread.a') $FT_LIBS -ldl -lpthread -lm \
 && gcc -O1 -Wall -Wextra -Werror -static -I src -I src/libbluray /src/textst_golden.c -o /usr/local/bin/textst_golden \
      $(find build -name 'libbluray.a') $(find build -name 'libudfread.a') $FT_LIBS -ldl -lpthread -lm
