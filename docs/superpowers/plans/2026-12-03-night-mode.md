# Night Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A device switch, Night mode, that raises speech and lowers loud effects on every audio the player decodes, with no added delay.

**Architecture:** A pure `NightMode` class (compressor and limiter with one gain for all channels) owned by `AudioWriter` in the engine worker. `AudioWriter` lifts the centre and lowers the LFE before its downmix, then runs `NightMode` on each chunk after the secondary audio is added and before the ring. A `setNightMode` engine command switches it; a small UI store keeps the choice in `localStorage`.

**Tech Stack:** TypeScript, Vitest, React (the menu only).

**Spec:** `docs/superpowers/specs/2026-12-03-night-mode-design.md`

## Global Constraints

- Off is bit-for-bit today's output: with the mode off no sample and no object identity changes (`mixToOutput` still returns the same chunk when layouts match).
- No look-ahead and no delay: a chunk's `ptsUs` and `frames` never change.
- Values: centre (`FC`) +4 dB, `LFE` and `LFE2` −6 dB; compressor threshold −26 dBFS, ratio 3:1, soft knee, attack 10 ms, release 300 ms, make-up +8 dB; limiter ceiling −1 dBFS, immediate attack, release 100 ms.
- One gain for all channels; `LFE`/`LFE2` are left out of the level measurement.
- New files carry `// SPDX-License-Identifier: LGPL-3.0-or-later`; every export has a doc comment; no planning history in comments (`tests/documentation.test.ts`).
- Packages never import from `src/`. Storage key `bluray-web:night-mode`.
- `npm run devsite:model` after changing `packages/*/src` (else `npm test` fails with `stale model`); a new public controller method needs an example region in `packages/engine/examples/player-controller.browser.ts` and its line in `packages/engine/public-api.txt` if the barrel changes.
- Commit after each task, on `main`, only the task's files (other sessions work in this checkout); never push.

## Review Focus

1. A chunk at another sample rate than the last (48 kHz film, 96 kHz music, 44.1 kHz encodes): attack and release times must hold in milliseconds, not in samples. Test in Task 1.
2. Silence, then a full-scale burst (an explosion after a quiet scene): the first samples must not pass the ceiling. Test in Task 1.
3. NaN or infinite samples from a damaged frame must not poison the gain for the rest of the film: non-finite input is treated as 0 for the measurement and written as 0. Test in Task 1.
4. A source with no centre (stereo, mono) or already in the output's layout: no lift for the first, a lift without a downmix for the second. Tests in Task 2.
5. The switch flipped while chunks are queued: no chunk is processed twice or skipped, and switching off mid-stream resets nothing audible beyond the gain's own release. Test in Task 2.

---

### Task 1: `NightMode`, the compressor and limiter

**Files:**
- Create: `packages/engine/src/audio/night-mode.ts`
- Test: `packages/engine/src/audio/night-mode.test.ts`

**Interfaces:**
- Produces:
  - `export const NIGHT_CENTRE_DB = 4`, `export const NIGHT_LFE_DB = -6`
  - `export class NightMode { process(samples: Float32Array, frames: number, channels: ChannelLayout, sampleRate: number): Float32Array; reset(): void }` — returns a new array of the same length; never writes to `samples`. All `@internal`.

- [ ] **Step 1: Write the failing tests** (helpers: `tone(db, frames, channels, rate)` makes a 1 kHz sine at `db` dBFS peak on every channel; `peakDb(samples)` over the last half)

```ts
it('lifts a quiet tone by the make-up gain', () => { /* −40 dBFS in, 1 s stereo 48 kHz → −32 dBFS ±0.5 */ });
it('brings a loud tone down along the 3:1 curve', () => { /* −8 dBFS in → −26 + 18/3 + 8 = −12 dBFS ±1 */ });
it('never passes the ceiling', () => { /* 0.5 s of zeros then full-scale square: every |sample| ≤ 10^(−1/20) */ });
it('uses one gain for all channels', () => { /* L at −8 dBFS, R at −40 dBFS: out R/in R ratio equals out L/in L per frame */ });
it('leaves the LFE out of the measurement', () => { /* 5.1 with only LFE at 0 dBFS, others −40: FL comes out at −32 ±0.5 */ });
it('gives the same samples however the input is chunked', () => { /* one 4800-frame call vs 480+1000+3320: toEqual */ });
it('keeps attack and release times at another sample rate', () => { /* step −40→−8 dBFS at 48 kHz and 96 kHz: gain within 1 dB of settled after 50 ms in both */ });
it('writes non-finite samples as 0 and recovers', () => { /* a chunk with NaN and Infinity, then −40 dBFS tone → −32 ±0.5, all finite */ });
it('forgets its level on reset', () => { /* loud tone, reset(), first 10 frames of a −40 tone are at +8 dB gain ±0.5 */ });
it('does not write to its input', () => { /* copy before equals input after */ });
```

- [ ] **Step 2: Run** `npx vitest run packages/engine/src/audio/night-mode.test.ts` — Expected: FAIL, module not found.
- [ ] **Step 3: Implement `NightMode`.** A feed-forward design: per frame, level = max |sample| over non-LFE channels (non-finite → 0); a one-pole follower in dB with the attack and release coefficients computed from `sampleRate` each call; static curve with a 6 dB soft knee; make-up; then a limiter gain that drops at once to keep the frame's peak under the ceiling and recovers over 100 ms. State is two numbers (follower level, limiter gain).
- [ ] **Step 4: Run** the test file — Expected: PASS. Run `npx vitest run tests/documentation.test.ts` — PASS.
- [ ] **Step 5: Commit** `feat(engine): a night-mode compressor and limiter for the audio mix`

### Task 2: `AudioWriter` applies it

**Files:**
- Modify: `packages/engine/src/audio/audio-writer.ts`, `packages/engine/src/audio/channel-map.ts` (only if a helper is needed)
- Test: `packages/engine/src/audio/audio-writer.test.ts`

**Interfaces:**
- Consumes: `NightMode`, `NIGHT_CENTRE_DB`, `NIGHT_LFE_DB` from Task 1.
- Produces: `AudioWriter.setNightMode(on: boolean): void`.

- [ ] **Step 1: Write the failing tests** in the existing file's style (a fake `RingWriter` that records what is written):

```ts
it('writes the same samples as before when night mode is off', () => { /* 5.1 → stereo and stereo → stereo: equal to a writer that never heard of the mode; pass-through chunk identity kept */ });
it('lifts the centre into a stereo downmix', () => { /* 5.1 with only FC at −40 dBFS, mode on vs a NightMode run over the plain downmix: on is 4 dB louder ±0.2 */ });
it('lifts the centre and lowers the LFE when the layout already matches', () => { /* 5.1 → 5.1 ring: FC +4 dB and LFE −6 dB relative to FL's gain */ });
it('gives a source with no centre no lift', () => { /* stereo → stereo: equals NightMode.process of the input */ });
it('compresses the secondary audio with the film', () => { /* setSecondary(true), loud secondary + quiet primary: written peak ≤ ceiling and equals NightMode over the sum */ });
it('processes each chunk once, in order, when switched while chunks are queued', () => { /* ring full, enqueue 3 chunks, setNightMode(true), free the ring: frames written = frames queued, no gap; chunks written after the switch are processed */ });
it('resets the level at start()', () => { /* loud chunk, start(newBase), quiet chunk: first frames at full make-up gain */ });
```

- [ ] **Step 2: Run** `npx vitest run packages/engine/src/audio/audio-writer.test.ts` — Expected: the new tests FAIL (`setNightMode` is not a function).
- [ ] **Step 3: Implement.** `setNightMode` stores the flag. The lift scales the `FC` and `LFE`/`LFE2` source columns of the mix matrix (a matrix cached per source layout and per mode; an identity-with-lift matrix when the layouts match). `NightMode.process` runs on each chunk exactly once, after the secondary audio has been added and in playback order, at the last point before the ring write. `start()` calls `reset()`. Turning the mode off stops calling `process` and resets it.
- [ ] **Step 4: Run** the file, then `npx vitest run packages/engine/src/audio` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(engine): AudioWriter applies night mode (centre lift, compressor) before the ring`

### Task 3: the command, the player and the controller

**Files:**
- Modify: `packages/engine/src/protocol.ts` (beside `setSecondaryAudio`), `packages/engine/src/player.ts` (the command switch near line 1155; where `new AudioWriter` is made near line 1068), `packages/engine/src/controller/player-controller.ts` (beside `setSecondaryAudio`), `packages/engine/examples/player-controller.browser.ts`
- Test: `packages/engine/src/player.test.ts`, `packages/engine/src/controller/player-controller.test.ts`

**Interfaces:**
- Consumes: `AudioWriter.setNightMode`.
- Produces: `EngineCommand` member `{ readonly type: 'setNightMode'; readonly on: boolean }`; `PlayerController.setNightMode(on: boolean): void` (public, with `@example ../../examples/player-controller.browser.ts#setNightMode`).

- [ ] **Step 1: Write the failing tests.**

```ts
// player.test.ts
it('applies night mode to the writer it has and to one made later', () => { /* setNightMode{on:true} before audio starts, then play: the writer made at start has the mode on (observe via ring samples of a quiet fixture tone being louder than with it off) */ });
// player-controller.test.ts
it('posts setNightMode and repeats it to a new worker session', () => { /* setNightMode(true) posts {type:'setNightMode',on:true}; the choice is posted again where the controller re-sends its device settings (follow how setDeinterlace's saved mode is re-sent) */ });
```

- [ ] **Step 2: Run** both files with `-t "night mode"` — Expected: FAIL.
- [ ] **Step 3: Implement.** `Player` keeps `nightMode: boolean`, sets it on the command and passes it to each new `AudioWriter`. `PlayerController.setNightMode` remembers and posts it. Add the example region.
- [ ] **Step 4: Run** `npm run devsite:model`, then `npx vitest run packages/engine/src/player.test.ts packages/engine/src/controller tests/public-api.test.ts tests/examples.test.ts tests/documentation.test.ts` and `npm run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(engine): a setNightMode command through the player and the controller`

### Task 4: the setting, the menu and the documentation

**Files:**
- Create: `src/ui/night-mode.ts`, `src/ui/night-mode.test.ts`
- Modify: `src/ui/VideoOutputMenu.tsx` (and its test), `src/ui/ControlBar.tsx`, `src/ui/App.tsx` (beside `controller.setAudioChannels` at line 76), `docs/playing-discs.md`, `CHANGELOG.md`, `docs/roadmap.md`, `docs/real-player-audit.md` (E6), `CLAUDE.md` (the feature table and the device-settings line), `tests/e2e/playback.spec.ts` or the file holding the A/V sync test

**Interfaces:**
- Consumes: `PlayerController.setNightMode`.
- Produces: `NIGHT_MODE_KEY = 'bluray-web:night-mode'`; `class NightModeSetting { get(): boolean; choose(on: boolean): void; subscribe(listener: () => void): () => void }` and `nightModeSetting()` (the page's one instance), shaped like `audio-channels.ts`; `VideoOutputMenuProps.night?: { readonly on: boolean; onPick(on: boolean): void }`.

- [ ] **Step 1: Write the failing tests.**

```ts
// night-mode.test.ts
it('is off with nothing saved, and off when storage is unavailable', () => {});
it('saves "on" and removes the key for off', () => {});
it('tells its listeners on a change', () => {});
// VideoOutputMenu test (jsdom)
it('shows a Night mode switch under Sound, checked from its prop, and reports a pick', () => { /* role menuitemcheckbox, name "Night mode"; click → onPick(true) */ });
```

- [ ] **Step 2: Run** `npx vitest run src/ui/night-mode.test.ts src/ui/VideoOutputMenu` — Expected: FAIL.
- [ ] **Step 3: Implement.** The store; the menu item with the line "Louder speech, quieter effects, for low volume"; `ControlBar` passes `night` and calls `nightModeSetting().choose` and `controller.setNightMode`; `App` sends the saved choice when it sends the audio channels.
- [ ] **Step 4: Add one E2E case** beside the existing A/V sync test: the same disc with night mode on (set the key with `page.addInitScript`) holds the same sync bounds.
- [ ] **Step 5: Write the documentation:** a "Night mode" paragraph in the audio part of `docs/playing-discs.md` (what it does, that it is kept for the device, that it is Seikou's own processing and not the disc's dynamic range data); `CHANGELOG.md` under Unreleased ("Night mode: louder speech and quieter effects for watching at low volume, in the Video output menu"); the roadmap row reduced to headphone surround; a line on the audit's E6; CLAUDE.md's table row and device-settings line.
- [ ] **Step 6: Run** `npm test`, `npm run typecheck`, then `npm run build && npx playwright test playback -g "night mode" --project=chromium` — Expected: PASS.
- [ ] **Step 7: Commit** `feat: Night mode, a device setting for louder speech and quieter effects at low volume`
