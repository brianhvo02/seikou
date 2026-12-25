/*
 * Seikou audio decoder shim over FFmpeg libavcodec (eac3, dca, truehd, mp2, dst, dsd_msbf).
 * Copyright (c) 2026 Seikou contributors
 *
 * Original code, kept LGPL-2.1-or-later because it is compiled into audio.wasm with FFmpeg, which is LGPL-2.1-or-later,
 * so the module carries one licence.
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <emscripten/emscripten.h>
#include "libavcodec/avcodec.h"
#include "libavutil/channel_layout.h"
#include "libavutil/dict.h"
#include "libavutil/log.h"

#define MAX_CHANNELS 8

typedef struct Decoder {
  AVCodecContext *ctx;
  AVPacket *pkt;
  AVFrame *frame;
  /* The last audio_decode's output channels and their AVChannel ids. */
  int channels;
  enum AVChannel layout[8];
} Decoder;

EMSCRIPTEN_KEEPALIVE void audio_close(Decoder *d) {
  if (!d) return;
  avcodec_free_context(&d->ctx);
  av_packet_free(&d->pkt);
  av_frame_free(&d->frame);
  free(d);
}

/* Allocates a Decoder for an FFmpeg codec id, without opening it. */
static Decoder *decoder_alloc(enum AVCodecID id, const AVCodec **codec) {
  av_log_set_level(AV_LOG_QUIET);
  *codec = avcodec_find_decoder(id);
  if (!*codec) return NULL;
  Decoder *d = calloc(1, sizeof(*d));
  if (!d) return NULL;
  d->ctx = avcodec_alloc_context3(*codec);
  d->pkt = av_packet_alloc();
  d->frame = av_frame_alloc();
  if (!d->ctx || !d->pkt || !d->frame) {
    audio_close(d);
    return NULL;
  }
  return d;
}

/*
 * codec 0: AC-3 and E-AC-3 (FFmpeg's eac3 decoder handles both by bsid); 1: DTS core only; 2: DTS with its extensions
 * (XLL, XBR, X96, XXCH); 3: TrueHD; 4: MPEG Layer II. out_channels 2 asks for a stereo downmix; 6 asks TrueHD and DTS
 * for 5.1 (their own presentation or embedded downmix); anything else asks for nothing and the stream's own layout
 * comes out. Codecs 5 and 6 open only through audio_open_raw.
 */
EMSCRIPTEN_KEEPALIVE Decoder *audio_open(int codec, int out_channels) {
  if (codec < 0 || codec > 4) return NULL;
  enum AVCodecID id = codec == 1 || codec == 2 ? AV_CODEC_ID_DTS : codec == 3 ? AV_CODEC_ID_TRUEHD : codec == 4 ? AV_CODEC_ID_MP2 : AV_CODEC_ID_EAC3;
  const AVCodec *c;
  Decoder *d = decoder_alloc(id, &c);
  if (!d) return NULL;
  AVDictionary *opts = NULL;
  if (out_channels == 2) av_dict_set(&opts, "downmix", "stereo", 0);
  else if (out_channels == 6 && codec >= 2) av_dict_set(&opts, "downmix", "5.1(side)", 0);
  if (codec == 1) av_dict_set(&opts, "core_only", "1", 0);
  int ok = avcodec_open2(d->ctx, c, &opts) >= 0;
  /* avcodec_open2 removes the options it consumed. A leftover "core_only" means DTS extensions would be decoded: fail.
   * A leftover "downmix" is tolerated; the caller folds whatever layout comes out. */
  if (ok && codec == 1 && av_dict_get(opts, "core_only", NULL, 0)) ok = 0;
  av_dict_free(&opts);
  if (!ok) {
    audio_close(d);
    return NULL;
  }
  return d;
}

/*
 * A decoder for a stream whose packets do not say their channels or rate, which the container gives instead: codec 5
 * is DST (a Super Audio CD's lossless coding of DSD), 6 is plain DSD with the most significant bit first, the bytes
 * interleaved by channel. sample_rate is the DSD rate over eight (352800 for 2.8224 MHz), the rate both put out at.
 * channels 2 is stereo; 6 is 5.1 in the order front left, front right, centre, low frequency, side left, side right;
 * other counts take FFmpeg's default layout for the count.
 */
EMSCRIPTEN_KEEPALIVE Decoder *audio_open_raw(int codec, int channels, int sample_rate) {
  if ((codec != 5 && codec != 6) || channels < 1 || channels > MAX_CHANNELS || sample_rate <= 0) return NULL;
  const AVCodec *c;
  Decoder *d = decoder_alloc(codec == 5 ? AV_CODEC_ID_DST : AV_CODEC_ID_DSD_MSBF, &c);
  if (!d) return NULL;
  if (channels == 6) {
    AVChannelLayout l51 = (AVChannelLayout)AV_CHANNEL_LAYOUT_5POINT1;
    av_channel_layout_copy(&d->ctx->ch_layout, &l51);
  } else {
    av_channel_layout_default(&d->ctx->ch_layout, channels);
  }
  d->ctx->sample_rate = sample_rate;
  if (avcodec_open2(d->ctx, c, NULL) < 0) {
    audio_close(d);
    return NULL;
  }
  return d;
}

static float sample_at(const AVFrame *f, int ch, int i) {
  int n = f->ch_layout.nb_channels;
  switch (f->format) {
    case AV_SAMPLE_FMT_FLTP: return ((const float *)f->extended_data[ch])[i];
    case AV_SAMPLE_FMT_FLT: return ((const float *)f->extended_data[0])[i * n + ch];
    case AV_SAMPLE_FMT_S16P: return ((const int16_t *)f->extended_data[ch])[i] / 32768.0f;
    case AV_SAMPLE_FMT_S16: return ((const int16_t *)f->extended_data[0])[i * n + ch] / 32768.0f;
    case AV_SAMPLE_FMT_S32P: return ((const int32_t *)f->extended_data[ch])[i] / 2147483648.0f;
    case AV_SAMPLE_FMT_S32: return ((const int32_t *)f->extended_data[0])[i * n + ch] / 2147483648.0f;
    default: return 0.0f;
  }
}

/* Interleaved, in the decoder's own channel order (audio_channel names each). */
static int write_frame(Decoder *d, const AVFrame *f, float *out, int max_frames) {
  int n = f->nb_samples;
  int channels = f->ch_layout.nb_channels;
  if (n > max_frames) return -2;
  if (channels < 1 || channels > MAX_CHANNELS) return -3;
  if (d->channels != 0 && d->channels != channels) return -4; /* a layout change inside one packet: rejected */
  d->channels = channels;
  for (int c = 0; c < channels; c++) d->layout[c] = av_channel_layout_channel_from_index(&f->ch_layout, c);
  for (int i = 0; i < n; i++)
    for (int c = 0; c < channels; c++) out[i * channels + c] = sample_at(f, c, i);
  return n;
}

/* Decodes one packet; returns sample frames written to out (interleaved, audio_channels() each), or a negative error. */
EMSCRIPTEN_KEEPALIVE int audio_decode(Decoder *d, const uint8_t *in, int len, float *out, int max_frames) {
  av_packet_unref(d->pkt);
  if (av_new_packet(d->pkt, len) < 0) return -12;
  memcpy(d->pkt->data, in, len);
  if (avcodec_send_packet(d->ctx, d->pkt) < 0) return -1;
  d->channels = 0;
  int total = 0;
  for (;;) {
    int r = avcodec_receive_frame(d->ctx, d->frame);
    if (r == AVERROR(EAGAIN) || r == AVERROR_EOF) break;
    if (r < 0) return -1;
    int n = write_frame(d, d->frame, out + total * (d->channels ? d->channels : 0), max_frames - total);
    av_frame_unref(d->frame);
    if (n < 0) return n;
    total += n;
  }
  return total;
}

/* The channel count of the last audio_decode's output; 0 when that packet put out no frame (the layout is then unset). */
EMSCRIPTEN_KEEPALIVE int audio_channels(Decoder *d) { return d->channels; }

/* The AVChannel of output channel i of the last audio_decode; -1 for an index beyond audio_channels (none when it was 0). */
EMSCRIPTEN_KEEPALIVE int audio_channel(Decoder *d, int i) { return i >= 0 && i < d->channels ? (int)d->layout[i] : -1; }

EMSCRIPTEN_KEEPALIVE int audio_sample_rate(Decoder *d) { return d->ctx->sample_rate; }

/*
 * The decoder's profile after the last packet (AV_PROFILE_*): for DTS it says what was decoded, since dcadec falls back
 * to the core quietly on an XLL error (DTS-HD MA 60-62 with XLL, HRA 50 for a core with extension substream parts).
 */
EMSCRIPTEN_KEEPALIVE int audio_profile(Decoder *d) { return d->ctx->profile; }

EMSCRIPTEN_KEEPALIVE void audio_reset(Decoder *d) { avcodec_flush_buffers(d->ctx); }
