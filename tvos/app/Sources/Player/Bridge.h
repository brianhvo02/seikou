// SPDX-License-Identifier: LGPL-3.0-or-later
// The system's C libraries the app calls from Swift.
#include <zlib.h>
// The BD-J C module, compiled into the app (packages/bdj/native/exports.c; Sources/Player/NativeLoop.swift), with the Mac
// native host's counters around its loop (tools/bdj-bench/native-host/host.h, which includes bdj.h).
#include "host.h"
// The engine's shim over FFmpeg's sound decoders (packages/engine/wasm/audio/shim.c, which has no header). Linked only
// when tvos/build-audio.sh has built FFmpeg, and called only then (SEIKOU_NATIVE_AUDIO; Sources/Player/AudioDecoders.swift).
#include <stdint.h>
struct Decoder;
struct Decoder *audio_open(int codec, int out_channels);
struct Decoder *audio_open_raw(int codec, int channels, int sample_rate);
int audio_decode(struct Decoder *d, const uint8_t *in, int len, float *out, int max_frames);
int audio_channels(struct Decoder *d);
int audio_channel(struct Decoder *d, int i);
int audio_sample_rate(struct Decoder *d);
int audio_profile(struct Decoder *d);
void audio_reset(struct Decoder *d);
void audio_close(struct Decoder *d);
// The sound's per-sample loops (Sources/Player/audio-kernels.c).
#include "audio-kernels.h"
// Objective-C exceptions, caught for Swift (Sources/Player/Catch.m).
#import "Catch.h"
