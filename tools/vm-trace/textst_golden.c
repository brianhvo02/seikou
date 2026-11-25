/*
 * textst_golden: runs one TextST clip through libbluray's graphics controller and prints what it draws as JSON.
 * Usage: textst_golden <clip.m2ts> <clip.clpi> <AUXDATA dir> <char code>
 *        textst_golden --list <PLAYLIST dir>   (one "<clip> <char code>" line per TextST clip the playlists name,
 *                                               as _find_pg_stream finds them: a PG entry of coding type 0x92 on a
 *                                               sub-path names that sub-path's clip)
 *
 * It does what bluray.c's _preload_textst_subpath does, through the graphics controller's own API: the whole clip to
 * gc_decode_ts (PID 0x1800, no PTS gate), the clip's fonts (CLPI font info, AUXDATA/<id>.otf) to gc_add_font, then
 * GC_CTRL_PG_CHARCODE. Then it runs GC_CTRL_PG_UPDATE at every dialog's start and end, in time order, with the 45 kHz
 * parameter _update_textst_timer passes (the 90 kHz time halved). The overlay operations are applied to a buffered PG
 * plane with OverlayPlane's semantics (plane.h), and each step lists them with the plane's hash after every flush.
 * Output format: tests/vm-trace/textst.test.ts.

 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */
#include <dirent.h>
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

#include "libbluray/register.h"
#include "libbluray/bdnav/clpi_data.h"
#include "libbluray/bdnav/clpi_parse.h"
#include "libbluray/bdnav/mpls_data.h"
#include "libbluray/bdnav/mpls_parse.h"
#include "libbluray/decoders/graphics_controller.h"
#include "libbluray/decoders/graphics_processor.h"
#include "libbluray/decoders/overlay.h"
#include "libbluray/bdnav/uo_mask.h"
#include "plane.h"

#define TEXTST_PID  0x1800
#define UNIT_SIZE   6144

static uint8_t pg_plane[PLANE_BYTES];
static uint8_t pg_back[PLANE_BYTES];
static int in_step, ops_in_step;

static const char *const CMD_NAMES[] = { "init", "close", "clear", "draw", "wipe", "hide", "flush" };

/* The PG plane as OverlayPlane in buffered mode (vm_trace.c's overlay_proc), with each operation printed. */
static void overlay_proc(void *handle, const struct bd_overlay_s * const ov)
{
    (void)handle;
    if (!ov || ov->plane != BD_OVERLAY_PG) {
        return;
    }
    switch (ov->cmd) {
        case BD_OVERLAY_INIT:
        case BD_OVERLAY_CLOSE:
        case BD_OVERLAY_CLEAR:
            memset(pg_back, 0, PLANE_BYTES);
            memset(pg_plane, 0, PLANE_BYTES);
            break;
        case BD_OVERLAY_WIPE:
            plane_wipe(pg_back, ov);
            break;
        case BD_OVERLAY_DRAW:
            plane_draw(pg_back, ov);
            break;
        case BD_OVERLAY_FLUSH:
            memcpy(pg_plane, pg_back, PLANE_BYTES);
            break;
        default:
            break;
    }
    if (!in_step) {
        return;
    }
    printf("%s{\"cmd\":\"%s\",\"pts\":%" PRId64 ",\"x\":%u,\"y\":%u,\"w\":%u,\"h\":%u",
           ops_in_step++ ? "," : "", ov->cmd <= BD_OVERLAY_FLUSH ? CMD_NAMES[ov->cmd] : "?",
           ov->pts, (unsigned)ov->x, (unsigned)ov->y, (unsigned)ov->w, (unsigned)ov->h);
    if (ov->cmd == BD_OVERLAY_FLUSH) {
        printf(",\"hash\":\"%s\"", plane_hash(pg_plane));
    }
    printf("}");
}

static uint8_t *read_file(const char *path, size_t *size)
{
    FILE *f = fopen(path, "rb");
    uint8_t *data;
    long len;
    if (!f) {
        return NULL;
    }
    fseek(f, 0, SEEK_END);
    len = ftell(f);
    fseek(f, 0, SEEK_SET);
    data = malloc(len > 0 ? (size_t)len : 1);
    if (!data || fread(data, 1, (size_t)len, f) != (size_t)len) {
        free(data);
        fclose(f);
        return NULL;
    }
    fclose(f);
    *size = (size_t)len;
    return data;
}

static int cmp_i64(const void *a, const void *b)
{
    int64_t x = *(const int64_t *)a, y = *(const int64_t *)b;
    return x < y ? -1 : x > y;
}

static int cmp_name(const void *a, const void *b)
{
    return strcmp(*(char *const *)a, *(char *const *)b);
}

/* --list: the TextST clips of every playlist in the folder, sorted by clip id, each once with its first char code */
static int list_clips(const char *dir)
{
    DIR *d = opendir(dir);
    struct dirent *e;
    char *lines[1024];
    unsigned n = 0, ii;

    if (!d) {
        fprintf(stderr, "cannot open %s\n", dir);
        return 2;
    }
    while ((e = readdir(d)) != NULL) {
        size_t len = strlen(e->d_name);
        char path[4096];
        struct mpls_pl *pl;
        unsigned pi, s;
        if (len < 5 || strcasecmp(e->d_name + len - 5, ".mpls")) {
            continue;
        }
        snprintf(path, sizeof(path), "%s/%s", dir, e->d_name);
        pl = mpls_parse(path);
        if (!pl) {
            continue;
        }
        for (pi = 0; pi < pl->list_count; pi++) {
            const MPLS_STN *stn = &pl->play_item[pi].stn;
            for (s = 0; s < stn->num_pg; s++) {
                const MPLS_STREAM *st = &stn->pg[s];
                char line[32];
                unsigned k, dup = 0;
                if (st->coding_type != 0x92 || st->stream_type != 2 || st->subpath_id >= pl->sub_count ||
                    st->subclip_id >= pl->sub_path[st->subpath_id].sub_playitem_count) {
                    continue;
                }
                snprintf(line, sizeof(line), "%.5s %u",
                         pl->sub_path[st->subpath_id].sub_play_item[st->subclip_id].clip[0].clip_id, st->char_code);
                for (k = 0; k < n; k++) {
                    dup |= !strncmp(lines[k], line, 5);
                }
                if (!dup && n < sizeof(lines) / sizeof(lines[0])) {
                    lines[n++] = strdup(line);
                }
            }
        }
        mpls_free(&pl);
    }
    closedir(d);
    qsort(lines, n, sizeof(lines[0]), cmp_name);
    for (ii = 0; ii < n; ii++) {
        printf("%s\n", lines[ii]);
        free(lines[ii]);
    }
    return 0;
}

int main(int argc, char **argv)
{
    uint8_t *clip;
    size_t clip_size;
    unsigned units, ii, n_times = 0, n_steps = 0;
    int64_t *times;
    struct clpi_cl *cl;
    BD_REGISTERS *regs;
    GRAPHICS_CONTROLLER *gc;
    GRAPHICS_PROCESSOR *gp;
    PG_DISPLAY_SET *set = NULL;
    const char *name;

    if (argc == 3 && !strcmp(argv[1], "--list")) {
        return list_clips(argv[2]);
    }
    if (argc != 5) {
        fprintf(stderr, "usage: %s <clip.m2ts> <clip.clpi> <AUXDATA dir> <char code>\n", argv[0]);
        return 2;
    }
    clip = read_file(argv[1], &clip_size);
    if (!clip) {
        fprintf(stderr, "cannot read %s\n", argv[1]);
        return 2;
    }
    units = (unsigned)(clip_size / UNIT_SIZE);
    cl = clpi_parse(argv[2]);
    if (!cl) {
        fprintf(stderr, "cannot parse %s\n", argv[2]);
        return 2;
    }

    /* the dialog times, from a graphics processor of our own (the controller keeps its display set private) */
    gp = graphics_processor_init();
    graphics_processor_decode_ts(gp, &set, TEXTST_PID, clip, units, -1);
    if (!set || !set->dialog) {
        fprintf(stderr, "no TextST dialogs in %s\n", argv[1]);
        return 2;
    }
    times = calloc(2 * set->num_dialog + 1, sizeof(*times));
    for (ii = 0; ii < set->num_dialog; ii++) {
        times[n_times++] = set->dialog[ii].start_pts;
        times[n_times++] = set->dialog[ii].end_pts;
    }
    qsort(times, n_times, sizeof(*times), cmp_i64);

    regs = bd_registers_init();
    gc = gc_init(regs, NULL, overlay_proc);

    name = strrchr(argv[1], '/');
    name = name ? name + 1 : argv[1];
    printf("{\"clip\":\"%.5s\",\"charCode\":%d,\"dialogs\":%u,\"steps\":[", name, atoi(argv[4]), set->num_dialog);

    /* _preload_textst_subpath: decode, fonts, char code (operations outside a step are applied, not printed) */
    gc_decode_ts(gc, TEXTST_PID, clip, units, -1);
    gc_add_font(gc, NULL, (size_t)-1);
    for (ii = 0; ii < cl->clip.font_info.font_count; ii++) {
        char path[4096];
        size_t size = 0;
        uint8_t *data;
        snprintf(path, sizeof(path), "%s/%s.otf", argv[3], cl->clip.font_info.font[ii].file_id);
        data = read_file(path, &size);
        if (data && size > 0 && gc_add_font(gc, data, size) < 0) {
            free(data);
        }
    }
    gc_run(gc, GC_CTRL_PG_CHARCODE, (uint32_t)atoi(argv[4]), NULL);

    for (ii = 0; ii < n_times; ii++) {
        GC_NAV_CMDS cmds = {-1, NULL, -1, 0, 0, EMPTY_UO_MASK};
        uint32_t stc = (uint32_t)(times[ii] >> 1);
        if (ii > 0 && (times[ii] >> 1) == (times[ii - 1] >> 1)) {
            continue;
        }
        printf("%s{\"nowPts\":%" PRId64 ",\"ops\":[", n_steps++ ? "," : "", (int64_t)stc << 1);
        in_step = 1;
        ops_in_step = 0;
        gc_run(gc, GC_CTRL_PG_UPDATE, stc, &cmds);
        in_step = 0;
        printf("],\"planeHash\":\"%s\"}", plane_hash(pg_plane));
    }
    printf("]}\n");

    gc_free(&gc);
    bd_registers_free(regs);
    pg_display_set_free(&set);
    graphics_processor_free(&gp);
    clpi_free(&cl);
    free(times);
    free(clip);
    return 0;
}
