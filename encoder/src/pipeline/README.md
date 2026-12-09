# pipeline/: VapourSynth scripts and tool chains

The encoder never decodes or encodes in-process. It writes a small VapourSynth script for each stream, runs `vspipe` on it and pipes the output into the encoder program, so no intermediate file is written. This area builds the scripts, runs the two-process chains (one for the video and one per audio stream) and checks each decoded audio stream on its way to opusenc.

## Uses

`plan/` (episode plans), `disc/` (stream codes) and `audio/` (the WAV header reader).

## Concepts

- Script. A `.vpy` file (Python). For each segment of an episode it opens the clip with the BestSource plugin, cuts the planned frame or sample range and joins the cuts. Paths are embedded as Python raw strings, so a path with a single quote is refused rather than escaped.
- BestSource. It decodes frame-accurately by first indexing the file (see its README, https://github.com/vapoursynth/bestsource). The arguments used here: `cachemode=4` keeps the index under `cachepath` and reuses it on later runs; `cachepath` is a file prefix, not a directory, so each clip gets its own prefix; `adjustdelay=-1` pads or trims audio so sample 0 is the first video frame; `track=-n` picks the n-th audio stream libavformat finds in the clip; the planner works out `n` for each stream and clip from the clip's PMT (`bsTrack`, see `plan/` and `disc/pmt.ts`), and each audio script uses its own stream's `n` clip by clip.
- Checks in the script. VapourSynth clamps slices silently, so a clip shorter than planned would shorten the episode and shift every later chapter. The video script raises when a clip has too few frames. The audio script instead pads with silence when the audio ends a little before the video (audio that started before the video was trimmed at the front).
- Chain. `vspipe script.vpy - -c y4m | SvtAv1EncApp ...` for video and `vspipe script.vpy - -c wav | guardWav | opusenc ...` for each audio stream. The last process's stdout is the result: an IVF stream of AV1 packets, or an Ogg Opus stream. A failure in either process kills the other and rejects `done` with a `ChainError` that carries the tool's last stderr output.
- FLAC for a remux. `vspipe script.vpy - -c wav | guardWav | flac --ogg --best --ignore-chunk-sizes --silent -o - -` encodes an LPCM stream losslessly; the result is an Ogg FLAC stream (`mux/ogg-flac.ts` reads it). The FLAC keeps the source's bit depth with no conversion: vspipe writes BestSource's 24-bit audio (`Audio24`) as a WAVE_FORMAT_EXTENSIBLE file with 24-bit samples in 3 bytes (block align 6 for stereo), not padded to 32, so flac reads 24-bit samples, and 16-bit stays 16 (checked by `flac-chain.test.ts` on `fixtures/disc-lpcm24` and `fixtures/disc1`). Decoding flac's output gives back vspipe's samples byte for byte. vspipe writes the `data` chunk's real size; `--ignore-chunk-sizes` only makes flac read to the end of the pipe. On the way into flac the WAV also passes `digestWav`, which counts its sample frames and takes the MD5 of its sample bytes: FLAC's STREAMINFO MD5 is over the samples signed, little-endian and interleaved in the fewest whole bytes of the bits per sample, which is what vspipe's integer WAV holds, so the remux can write the total samples and MD5 that flac, unable to seek back in a pipe, leaves at 0.
- One chain per audio stream. The Matroska writer pulls packets from every track in timestamp order. Were one vspipe to feed several opusencs, it would block on whichever pipe the writer is not draining and stall the rest, so each stream gets its own vspipe and opusenc, and `encode` starts every chain before reading any. When one chain fails, `encode` stops the others.
- The WAV guard. BestSource picks an audio stream by position, and nothing in its output says which stream it decoded. `guardWav` reads the WAV header vspipe writes (with `parseWavHeader` from `audio/wav.ts`) and compares its channel count and sample rate with what the playlist's stream table says about the stream the script was meant to decode; a mismatch errors the stream with, for example, `PID 0x1101: BestSource gave 2 channels at 48000 Hz; the disc says 6 channels at 48000 Hz`, and the chain stops before opusenc encodes anything. The table's multi-channel code covers 5.1 and 7.1 alike, so an expectation above two channels accepts any count above two. The bytes pass through unchanged.

## API

- `buildVideoScript(plan, { cacheDir })` and `buildAudioScript(plan, { cacheDir }, trackIndex)` return script text; `trackIndex` is the 0-based position of the stream among those the plan was made with. `buildSpeechAudioScript(plan, { cacheDir })` returns the audio script that subtitle alignment decodes (see `audio/`): today `buildAudioScript` of the first planned stream (the helper plans only the playlist's first STN audio stream), kept separate so a conversion added to the encode's audio does not change what alignment hears.
- `videoSourceLines(plan, { cacheDir })` is the start of every video script: the segments' sources, slices and join into `clip`, at the source's format. `buildVideoScript` converts it for SVT-AV1; the remux's fingerprint script (`second/`) resizes it, so both read the same frames.
- `videoChain(tools, scriptPath, svtArgs)` and `audioChain(tools, scriptPath, opusArgs, expected)` return a `Chain`: `stream` (read it), `done` (await it for the outcome), `abort(reason)`, `exited` (resolves once both processes have exited; a process that ignores SIGTERM is killed after 5 s). `expected` (`WavExpectation`: PID, channels, sample rate; a `SelectedAudio` will do) is what the audio chain's guard checks.
- `flacChain(tools, scriptPath, expected)` is the remux's audio chain, a `FlacChain`: a `Chain` with `pcm`, the WAV's `PcmDigest` (frames, MD5, bits per sample) once vspipe's output has ended; its `tools` are a `RemuxToolPaths` (`vspipe`, `flac`).
- `digestWav(stream)` returns `{ stream, digest }`: the pass-through and its `PcmDigest`.
- `guardWav(stream, expected)` returns the guarded pass-through; its failure is a `WavGuardError`.
- `ToolPaths` names the three programs of an encode, `RemuxToolPaths` the two of a remux (`findTools(env, { remux: true })` in `tools.ts`, `flac` overridden by `ENCODING_TOOLS_FLAC`); `ChainError` is the failure type.

## Files

- `vpy.ts`: script text and the BestSource arguments.
- `chain.ts`: process wiring, stderr capture, failure ordering. A consumer must drain `stream` or `done` cannot settle.
- `wav-guard.ts`: the header check between vspipe and opusenc.
- `pcm-digest.ts`: the sample count and MD5 between vspipe and flac.
- Tests: `encoder/tests/pipeline/`; those that run the real tools skip when `vspipe`, BestSource, SvtAv1EncApp, opusenc or (for the FLAC chain) `flac` are missing.

## Documentation

- [Encoding tools design (spec)](../../docs/superpowers/specs/2026-11-06-encoding-tools-design.md)
- [M1 pipeline prototype (plan)](../../docs/superpowers/plans/2026-11-06-m1-pipeline-prototype.md)
- [VapourSynth documentation](https://www.vapoursynth.com/doc/)
- [BestSource](https://github.com/vapoursynth/bestsource)
- [SVT-AV1](https://gitlab.com/AOMediaCodec/SVT-AV1)
- [opusenc](https://opus-codec.org/docs/opus-tools/opusenc.html)
- [flac](https://xiph.org/flac/documentation_tools_flac.html)
