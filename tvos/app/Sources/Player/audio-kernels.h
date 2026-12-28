// SPDX-License-Identifier: LGPL-3.0-or-later
// The sound's per-sample loops for the player's script (audio-kernels.c). The caller says how long every array is by the
// counts it gives, and has checked them: nothing here looks past what they name.
#ifndef SEIKOU_AUDIO_KERNELS_H
#define SEIKOU_AUDIO_KERNELS_H

/** The most channels a frame may have. */
#define SEIKOU_MAX_CHANNELS 32

void seikou_mix(const float *in, int frames, int source_count, const double *matrix, float *out, int out_count);
int seikou_filter(const float *in, int channels, const float *coeffs, int taps, int up, int down, int pos, int limit, float *out);
void seikou_interleave(const float *const *planes, int channels, int frames, float *out);
void seikou_deinterleave(const float *in, int channels, int frames, float *const *planes);
void seikou_add(float *out, const float *in, int length, double gain);
/**
 * The app's sound output (Audio.swift): `available` frames of the interleaved `ring` from frame `at`, which wraps at
 * `capacity`, into one array a channel. Row i goes to `out[i]`: with `fold` (`rows` rows of `ring_channels` gains) the
 * ring's channels mixed by row i, else the ring's channel i for as many as both have. Answers the peak of what was read.
 */
float seikou_fill(const float *ring, int at, int available, int capacity, int ring_channels, float *const *out, int rows, const double *fold);

#endif
