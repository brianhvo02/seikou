// Speed test driver for edge264 (BSD-3-Clause): decodes an Annex B stream held in memory and counts pictures.
#include <errno.h>
#include <stdint.h>
#include <stddef.h>
#include "edge264.h"
int bench(const uint8_t *buf, int size, int threads, int *width, int *height) {
	const uint8_t *nal = buf + 3 + (buf[2] == 0);
	const uint8_t *end = buf + size;
	Edge264Decoder *dec = edge264_alloc(threads, NULL, NULL, 0, NULL, NULL, NULL);
	if (!dec) return -1;
	Edge264Frame frm;
	int res, frames = 0;
	unsigned sum = 0;
	do {
		const uint8_t *start_code = edge264_find_start_code(nal, end, 0);
		res = edge264_decode_NAL(dec, nal, start_code, NULL, NULL);
		while (!edge264_get_frame(dec, &frm, 0)) {
			frames++;
			*width = frm.width_Y; *height = frm.height_Y;
			sum += frm.samples[0][(frm.height_Y / 2) * frm.stride_Y + frm.width_Y / 2];
		}
		if (res != ENOBUFS) nal = start_code < end ? start_code + 3 : end;
	} while (res != ENODATA && res != EINVAL && res != ENOMEM);
	edge264_free(&dec);
	return frames + (sum & 0);
}
