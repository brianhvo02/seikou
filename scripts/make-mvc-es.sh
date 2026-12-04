#!/usr/bin/env bash
# SPDX-License-Identifier: LGPL-3.0-or-later
# Builds fixtures/synthetic/mvc-es: a small two-view H.264 MVC stream (base view and dependent view, as a 3D Blu-ray
# carries them) with the encoder's own reconstruction of each view, for the 3D decoder's tests and disc-3d.
#
# No free encoder writes MVC but the reference software, JMVC 8.5 (ITU, "available to anyone, free of license or
# royalty fees"; fetched here, never committed). It is built in Docker with the flags its 2009 C++ needs on a current
# compiler. JMVC writes one IDR picture per sequence, so the four seconds are four sequences of 24 pictures, each
# closed, joined by scripts/make-mvc-es.ts: a seek lands on any of them. 320x176 because JMVC wants multiples of 16.
# The views: testsrc2, and the same shifted 8 pixels right with a white square at (40, 40, 16, 16) in the right view only.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
JMVC_COMMIT=0d7ff39008943c1b2450c22f88e95d6318dd4a75 # tag JMVC_8_5
IMAGE=debian@sha256:3cda3ca472ce45507a5109c6a3907093e24d9ae67d55954c9a07a45665dafba2
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
FRAME=$((320 * 176 * 3 / 2))

ffmpeg -v error -f lavfi -i "testsrc2=s=320x176:r=24000/1001" -frames:v 96 -pix_fmt yuv420p -f rawvideo "$WORK/v_0.yuv"
ffmpeg -v error -f lavfi -i "testsrc2=s=320x176:r=24000/1001" -frames:v 96 \
  -vf "pad=328:176:8:0:black,crop=320:176:0:0,drawbox=x=40:y=40:w=16:h=16:color=white:t=fill" -pix_fmt yuv420p -f rawvideo "$WORK/v_1.yuv"
for k in 0 1 2 3; do
  for v in 0 1; do dd if="$WORK/v_$v.yuv" of="$WORK/s${k}_$v.yuv" bs=$FRAME skip=$((24 * k)) count=24 status=none; done
  cat > "$WORK/s$k.cfg" <<EOF
InputFile               s$k
OutputFile              o$k
ReconFile               r$k
SourceWidth             320
SourceHeight            176
FrameRate               24.0
FramesToBeEncoded       24
SymbolMode              1
FRExt                   1
BasisQP                 28
GOPSize                 1
IntraPeriod             24
NumberReferenceFrames   2
InterPredPicsFirst      1
DeltaLayer0Quant        0
DeltaLayer1Quant        3
DeltaLayer2Quant        4
DeltaLayer3Quant        5
DeltaLayer4Quant        6
DeltaLayer5Quant        7
SearchMode              4
SearchFuncFullPel       3
SearchFuncSubPel        2
SearchRange             32
BiPredIter              4
IterSearchRange         8
LoopFilterDisable       0
LoopFilterAlphaC0Offset 0
LoopFilterBetaOffset    0
WeightedPrediction      0
WeightedBiprediction    0
PDISEIMessage           0
PDIInitialDelayAnc      2
PDIInitialDelayNonAnc   2
NumViewsMinusOne        1
ViewOrder               0-1
View_ID                 0
Fwd_NumAnchorRefs       0
Bwd_NumAnchorRefs       0
Fwd_NumNonAnchorRefs    0
Bwd_NumNonAnchorRefs    0
View_ID                 1
Fwd_NumAnchorRefs       1
Bwd_NumAnchorRefs       0
Fwd_NumNonAnchorRefs    1
Bwd_NumNonAnchorRefs    0
Fwd_AnchorRefs          0 0
Fwd_NonAnchorRefs       0 0
EOF
done

docker run --rm --platform linux/amd64 -v "$WORK:/work" "$IMAGE" bash -euc '
  apt-get update -qq >/dev/null && apt-get install -y -qq --no-install-recommends g++ make git ca-certificates >/dev/null 2>&1
  git clone --quiet https://vcgit.hhi.fraunhofer.de/jvet/jmvc.git /jmvc && git -C /jmvc checkout --quiet '"$JMVC_COMMIT"'
  make -C /jmvc/JMVC/H264Extension/build/linux release CPP="g++ -fpermissive -w -std=gnu++98 -include cstdio -include cstdlib -include cstring -include unistd.h" >/dev/null 2>&1
  cd /work
  for k in 0 1 2 3; do for v in 0 1; do /jmvc/bin/H264AVCEncoderLibTestStatic -vf s$k.cfg $v >/dev/null; done; done
  chown -R "$(stat -c %u:%g /work)" /work
'
cd "$ROOT" && npx tsx scripts/make-mvc-es.ts "$WORK" fixtures/synthetic/mvc-es
