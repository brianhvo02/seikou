# The 3D speed probe's clip

`h264-1080p.264`: 30 pictures of 1080p H.264 High at about 26 Mbit/s (a 3D Blu-ray's base view), made by
`npx tsx scripts/make-mvc-bench.ts` (ffmpeg with libx264; a test pattern under noise). The player decodes it with the
MVC decoder to learn whether a device decodes a 3D pair in time: a pair costs about 1.34 times its base view.
