// SPDX-License-Identifier: LGPL-3.0-or-later
// The loops of the engine's script kernels (packages/engine/src/audio/kernels.ts), for a script that runs without a JIT.
// Same order of operations and same widths (samples and gains are floats, sums are doubles), so the same bits come out:
// no fusing of a product and a sum, which would round once where the script rounds twice. No allocation.
#include "audio-kernels.h"

#pragma STDC FP_CONTRACT OFF

void seikou_mix(const float *in, int frames, int source_count, const double *matrix, float *out, int out_count) {
    for (int f = 0; f < frames; f++) {
        const float *src = in + (long)f * source_count;
        float *dst = out + (long)f * out_count;
        for (int i = 0; i < out_count; i++) {
            const double *row = matrix + (long)i * source_count;
            double v = 0;
            for (int j = 0; j < source_count; j++) {
                double g = row[j];
                if (g != 0) v += (double)src[j] * g;
            }
            dst[i] = (float)v;
        }
    }
}

int seikou_filter(const float *in, int channels, const float *coeffs, int taps, int up, int down, int pos, int limit, float *out) {
    double acc[SEIKOU_MAX_CHANNELS];
    int frames = 0;
    for (long at = pos; at < limit; at += down) {
        long newest = taps - 1 + at / up;
        const float *phase = coeffs + (at % up) * taps;
        for (int j = 0; j < channels; j++) acc[j] = 0;
        for (int k = 0; k < taps; k++) {
            const float *frame = in + (newest - k) * channels;
            double c = phase[k];
            for (int j = 0; j < channels; j++) acc[j] += (double)frame[j] * c;
        }
        for (int j = 0; j < channels; j++) out[(long)frames * channels + j] = (float)acc[j];
        frames++;
    }
    return frames;
}

void seikou_interleave(const float *const *planes, int channels, int frames, float *out) {
    for (int c = 0; c < channels; c++) {
        const float *p = planes[c];
        for (int i = 0; i < frames; i++) out[(long)i * channels + c] = p[i];
    }
}

void seikou_deinterleave(const float *in, int channels, int frames, float *const *planes) {
    for (int c = 0; c < channels; c++) {
        float *p = planes[c];
        for (int i = 0; i < frames; i++) p[i] = in[(long)i * channels + c];
    }
}

void seikou_add(float *out, const float *in, int length, double gain) {
    for (int i = 0; i < length; i++) out[i] = (float)((double)out[i] + (double)in[i] * gain);
}

float seikou_fill(const float *ring, int at, int available, int capacity, int ring_channels, float *const *out, int rows, const double *fold) {
    float peak = 0;
    int f = at;
    for (int i = 0; i < available; i++) {
        const float *frame = ring + (long)f * ring_channels;
        for (int c = 0; c < ring_channels; c++) {
            float a = __builtin_fabsf(frame[c]);
            if (a > peak) peak = a;
        }
        if (fold) {
            for (int row = 0; row < rows; row++) {
                const double *gains = fold + (long)row * ring_channels;
                double v = 0;
                for (int c = 0; c < ring_channels; c++) v += gains[c] * (double)frame[c];
                out[row][i] = (float)v;
            }
        } else {
            for (int c = 0; c < ring_channels && c < rows; c++) out[c][i] = frame[c];
        }
        if (++f == capacity) f = 0;
    }
    return peak;
}
