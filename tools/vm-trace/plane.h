/*
 * plane.h: Y,Cr,Cb,T overlay planes with the semantics and hash of packages/pg/src/overlay-plane.ts, shared by
 * vm_trace.c and textst_golden.c.

 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */
#ifndef VM_TRACE_PLANE_H
#define VM_TRACE_PLANE_H

#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "libbluray/decoders/overlay.h"

#define PLANE_W     1920
#define PLANE_H     1080
#define PLANE_BYTES (PLANE_W * PLANE_H * 4)

static void plane_put(uint8_t *plane, unsigned x, unsigned y, const BD_PG_PALETTE_ENTRY *pe)
{
    uint8_t *p = &plane[(y * PLANE_W + x) * 4];
    p[0] = pe ? pe->Y : 0;
    p[1] = pe ? pe->Cr : 0;
    p[2] = pe ? pe->Cb : 0;
    p[3] = pe ? pe->T : 0;
}

/* OverlayPlane.draw: RLE rows from (x, y); a zero-length element ends the row once it is full, else is skipped */
static void plane_draw(uint8_t *plane, const struct bd_overlay_s *ov)
{
    long row = ov->y, col = 0;
    unsigned i;

    if (!ov->img || !ov->palette) {
        return;
    }
    for (i = 0;; i++) {
        const BD_PG_RLE_ELEM *e = &ov->img[i];
        long c, end;
        if (row >= (long)ov->y + ov->h) {
            break;
        }
        if (e->len == 0) {
            if (col >= ov->w) {
                row++;
                col = 0;
                continue;
            }
            /* libbluray terminates img with an end-of-line after the last row; an early zero is skipped */
            continue;
        }
        end = col + e->len < ov->w ? col + e->len : ov->w;
        if (row >= 0 && row < PLANE_H) {
            for (c = col; c < end; c++) {
                long x = ov->x + c;
                if (x >= 0 && x < PLANE_W) {
                    plane_put(plane, (unsigned)x, (unsigned)row, &ov->palette[e->color]);
                }
            }
        }
        col += e->len;
    }
}

/* FNV-1a 64 over every byte of a plane, as OverlayPlane.hash() */
static const char *plane_hash(const uint8_t *plane)
{
    static char out[17];
    uint64_t h = 0xcbf29ce484222325ull;
    size_t i;
    for (i = 0; i < PLANE_BYTES; i++) {
        h ^= plane[i];
        h *= 0x100000001b3ull;
    }
    snprintf(out, sizeof(out), "%016" PRIx64, h);
    return out;
}

/* OverlayPlane.wipe: the rectangle cleared to transparent, clipped to the plane */
static void plane_wipe(uint8_t *plane, const struct bd_overlay_s *ov)
{
    unsigned x, y;
    for (y = ov->y; y < (unsigned)ov->y + ov->h && y < PLANE_H; y++) {
        for (x = ov->x; x < (unsigned)ov->x + ov->w && x < PLANE_W; x++) {
            plane_put(plane, x, y, NULL);
        }
    }
}

#endif
