# Seikō on Apple TV, the stills behind a Java menu: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The still picture a disc's Java puts behind its menu is seen in the Apple TV app where Java put it, the film
is shown in the part of the screen Java gives it, and a still is not hidden by the last picture of a playlist that has
ended. The still goes when the engine says so.

**Architecture:** The engine's own `BackgroundStill` keeps deciding what fits and which still is current. The app's
script gives the BD-J provider a `decodeImage` that hands the encoded bytes to the app; the app decodes them with
ImageIO and keeps the picture under a number, and the script holds a stand-in with the width, the height and a
`close()` that frees it. The compositor stand-in's `setBackground` and `setVideoArea` become calls that put a layer
under the video's layer and move the video's layer. No pixel crosses into the script. Swift decodes and places what it
is told.

**Tech Stack:** TypeScript (strict) and Vitest; Swift, ImageIO, Core Animation, on tvOS 17+; `xcodegen` and XCTest in
the tvOS simulator.

**Spec:** `docs/superpowers/specs/2026-12-26-apple-tv-background-stills-design.md`. Read it first, with its section
10; this plan argues from it. The site's stills: `docs/known-issues.md`, "HAVi background stills". The app as it
stands: `tvos/README.md`.

**When:** after `docs/superpowers/plans/2026-12-26-apple-tv-deinterlacing.md` is carried out, on top of its branch
(`tvos-deinterlace`). `tvos/js/engine-parts.ts`, `engine-host.ts`, `fake-natives.ts` and the Swift under
`tvos/app/Sources/Player` were changing while this was written, so this plan names functions and anchors, never line
numbers. Where a named thing has moved, find it by name; where it is gone, stop and say so.

## Global Constraints

- No player rule is written in Swift. Which still shows, where, whether it fits the budget and when it goes is the
  engine's (`packages/bdj/src/background.ts`, `Player`); when the video's last picture is removed is `tvos/js/stills.ts`'s.
  A rule the site has is imported from a package, never written a second time in `tvos/js` (Task 1 exists for that).
  Swift decodes a file, keeps a picture under a number, and sets a layer's picture and frame.
- A disc that shows no still and places no video causes no new native call and no changed one. Task 4 pins it.
- Packages never import React or `src/`. `BackgroundStill`, `Player` and the engine's types are not changed; Task 1
  moves pure arithmetic out of `Compositor` and changes nothing the site draws.
- The natives are `stillDecode`, `stillFree`, `stillShow`, `stillHide`, `videoPlace`, `videoWhole`. None is a name of
  `DeinterlaceNatives` (`vtCanDeinterlace`, `vtKeep`, `vtBind`, `vtForget`, `vtMeasure`, `vtDrawRows`, `vtDrawField`,
  `vtShow`, `vtRate`, `vtDeinterlaceReset`, `vtDeinterlaceTake`), of `VideoNatives`, `OverlayNatives`, `NetNatives`
  or `AudioNatives`, nor `jpegDecode`.
- New files start with `SPDX-License-Identifier: LGPL-3.0-or-later`. Every export has a doc comment, and no comment
  names planning history (task, ruling or milestone numbers).
- The repo is public: made-up names only in code, tests, pictures and commit messages. Pictures in tests are made in
  code, or are the committed fixture's `bg.png`.
- "Seikō" in text a person reads rendered (Markdown prose, on-screen text), "Seikou" in identifiers, comments, paths,
  licence headers and logs.
- Nothing is installed on a television, and `devicectl` is never run. One simulator:
  "Apple TV 4K (4th generation) (at 1080p)".
- Commit by file name. Never `git add -A`, never `git stash`, never push. End each message with the two attribution
  lines the session gives.
- A user-facing change adds its line under `## Unreleased` in `CHANGELOG.md` in the same commit. Here that is Task 4,
  the commit that turns the feature on.
- After a change under `packages/*/src`: `npm run devsite:model`.
- Values: rectangles are the engine's normalised numbers (0 to 1) of the 16:9 screen rectangle; the budget is the
  constrained profile's `bdjDecodedImageBytes`, 16 MB, and is never read in `tvos/`; the app's own guard is
  4096×4096 pixels, as in `Jpeg.swift`.

## Commands

The steps name these by the word in bold.

- **types**: `npx tsc -b`; no output.
- **tv**: `npx vitest run --project tvos`; every test passes. For one file: `npx vitest run <file>`.
- **engine**: `npm run devsite:model`, then `npx vitest run packages/engine/src/render tests/documentation.test.ts tests/public-api.test.ts tests/examples.test.ts`; every test passes.
- **page** `<specs>`: stop a stale preview on :4173, `npm run build`, then `npx playwright test <specs> --project=chromium`;
  every test passes.
- **xcode**: `sh tvos/build-js.sh && (cd tvos/app && xcodegen generate)`, needed after Swift files are added.
- **swift** `[<class>]`: `xcodebuild test -project tvos/app/Seikou.xcodeproj -scheme Seikou -sdk appletvsimulator -destination 'platform=tvOS Simulator,name=Apple TV 4K (4th generation) (at 1080p)' -derivedDataPath tvos/app/build/dd -parallel-testing-enabled NO [-only-testing:SeikouTests/<class>]`; `** TEST SUCCEEDED **`.

## What the code says (the plan rests on these)

Found by name on `tvos-deinterlace`, 2026-12-26.

1. **The bytes already arrive.** Java's `background` message carries the still's encoded bytes and rectangle
   (`packages/bdj/src/bdj-worker.ts`, the host's `background`), through `JavaWorkers` and `tvos/js/mail.ts`, which
   carries a `Uint8Array`. `Player`'s `onBackground` shows it only when `bdj.decodeImage` is there and clears
   otherwise. `seikouBdjProvider` takes `decodeImage` as an option (`packages/bdj/src/provider.ts`);
   `createNativeEngine` gives none.
2. **What the engine uses of the image.** `BackgroundStill` reads `image.width`, `image.height` and calls
   `image.close()`; `Player` hands the `ShownStill` to `compositor.setBackground?.()` and nothing else touches it. An
   object with those three is enough. `replace` calls `onChange(next)` before `prev.image.close()`, and never
   `onChange(null)` when nothing was shown.
3. **When the still goes.** `stopBdj` calls `background.clear()` and `setBdjVideoArea(null)`; a late decode is closed
   by its generation. The `close` command stops BD-J before `setOpen(false)` runs in `makeController`'s `give`.
4. **The video's place.** `Compositor.placeVideo` (private) makes the area finite and not negative, clamps the clip
   into the picture, takes the area's part of the 16:9 rectangle (`fitRect(PLANE_WIDTH, PLANE_HEIGHT, …)`) and fits
   the clipped picture into it. With a whole clip that is "aspect-fit the picture into the area's box".
5. **No picture.** `teardownSession` emits `playlistCleared`, closes the decoder (the stand-in's `close()` sends
   nothing to the app) and calls `drawVideo(null)`, which the app's compositor stand-in ignores. `VideoOut.flush()`
   keeps the layer's picture; only `clear()` (`vtClear`) removes it, and `clear()` also flushes the decoder and
   empties what `resume()` would decode again. The stand-in's `drawVideo` is not a usable signal: the engine hears
   of pictures up to `HELD_PICTURES` late, so it draws null while the layer already shows the stream.
6. **The layers.** `VideoOut.place(in:)` adds the video's layer and the three planes to the player's view, sets the
   video's frame to the view's bounds and the planes' to the 16:9 rectangle. The view is black
   (`view.backgroundColor = .black` where `PlayerSurface` is made). The video's layer has `videoGravity = .resizeAspect`
   and no background colour.
7. **The profile.** `tvos/js/main.ts` runs `constrained`: `bdjDecodedImageBytes` is 16 MB.
8. **Tests there are.** `tests/bdj/background-xlet.test.ts` (the engine on `disc-bdj-background`: `bg.png`, 64×36,
   shown at `{ x: 0, y: 0, width: 0.5, height: 1 }`), `tests/e2e/bdj-menu.spec.ts` (the site), the compositor's
   "video area" tests (`packages/engine/src/render/compositor.test.ts`), `tvos/js/engine-host-java.test.ts` (Java in
   the process, on `disc-bdj-menu`), `tvos/app/Tests/JpegTests.swift` (pictures made in the test),
   `NativesTests.swift`.

### Not settled by reading

- Whether `AVSampleBufferDisplayLayer` lets what is under it show in its bars and while it holds no picture, and
  whether a test in the simulator can see that (Task 3 finds out first).
- How long a 1920×1080 PNG takes to decode on a television (the owner's check; the simulator's time is a Mac's).
- A real disc's use of the clip region (none of the fixtures has one).

## Findings

Found on 2026-12-26 in the simulator "Apple TV 4K (4th generation) (at 1080p)", tvOS 27.2 (24K150), Xcode 27.3 (27C47): a plain
green 640×480 picture on the video's layer over a red layer, drawn with `drawHierarchy`, a pixel read in the middle and
one in the left bar. No way round is needed; `testTheStillIsSeenBesideThePictureAndOnceItIsGone` keeps all three.

| | Question | Found | Then |
|---|---|---|---|
| S1 | Does a snapshot of the test window (`Snapshot.swift`'s `drawHierarchy`) show a picture given to the video's layer? | yes: the middle is green | no: S2 and S3 cannot be seen in the simulator; they join the owner's list in Task 5, and Task 3 goes on |
| S2 | Under a 4:3 picture, do the layer's bars show a red layer beneath it? | yes: the bar is red | no (black bars): `VideoOut` sets the layer's frame to the picture's own fitted rectangle inside its box, from the format's presentation dimensions, each time the format or the box changes; `testTheBarsShowTheStill` pins it |
| S3 | After `flushAndRemoveImage()`, does the layer show the red layer beneath it? | yes: the middle is red | no: `clear()` also hides the layer until the next picture is given; `testAClearedPictureShowsTheStill` pins it |

## Review Focus

Most likely first. Each is pinned by a test in the task named.

1. **A disc with no still plays differently than before.** No still call, no place call, no extra `vtClear`.
   (Task 4: `asks nothing of the app for stills…`; the test `clears the screen once a disc has closed` unchanged.)
2. **A film that never comes back.** `vtClear` flushes the decoder: sent after a unit of the next stream has gone to
   the app, it would leave the film without its key picture. (Task 2: `leaves a stream that has begun alone`. Task 4:
   `takes the ended playlist’s picture away under a still, once`.)
3. **A still left on the screen, or its picture never freed:** Java stops, the disc closes, a still replaces another,
   a decode is refused, a script starts again. (Task 2: replace order, clear, reset. Task 3: `testANewScriptFindsNothing`.
   Task 4: the fixture's close.)
4. **A still hidden when it should be seen:** behind the last picture of an ended playlist, or behind a film that Java
   put in a window. (Task 2: the gone picture, the area. Task 3: the frames, S2, S3.)
5. **The video left in a window** after Java stops or the disc closes. (Task 2: reset. Task 3: `testTheVideoGoesBackToTheWholeView`.)

## File map

```
packages/engine/src/render/video-place.ts     the arithmetic of a video area                       (Task 1)
tvos/js/engine-parts.ts                        StillNatives                                         (Task 2)
tvos/js/fake-natives.ts                        the app's stills, in memory                          (Task 2)
tvos/js/stills.ts                              KeptStill, StillScreen, tellingUnits                 (Task 2)
tvos/app/Sources/Player/Still.swift            the kept pictures and their layer                    (Task 3)
tvos/app/Sources/Player/Video.swift            the video's area; the still's layer under it         (Task 3)
tvos/app/Sources/Player/PlayerNatives.swift    the six natives                                      (Task 3)
tvos/js/engine-host.ts                         decodeImage, the compositor's setters, the wiring    (Task 4)
```

---

### Task 1: the arithmetic of a video area, as functions

Nothing a viewer sees changes. The app's script needs the area as the site reads it, and it must not be written twice.

**Files:** Create `packages/engine/src/render/video-place.ts`, `video-place.test.ts`. Modify
`packages/engine/src/render/compositor.ts` (`placeVideo`).

**Interfaces — produces** (`@internal`, imported as `@seikou/engine/render/video-place`):

```ts
/** The part of the 16:9 screen a video area names: `x` and `y` made finite (else 0), `width` and `height` finite and not negative (else 0). */
export function videoBox(area: VideoArea): ScreenRect;
/** The part of the picture a video area shows, kept inside the picture: every edge between 0 and 1. */
export function videoClip(area: VideoArea): ScreenRect;
/** Whether a clip, as `videoClip` gives it, is the whole picture. */
export function wholePicture(clip: ScreenRect): boolean;
/**
 * Where a picture of this display size is drawn on a canvas: fitted to it, or, with an area, its clip fitted into the
 * area's part of the 16:9 rectangle (`clip` is then the part of the picture to draw).
 */
export function placeVideo(area: VideoArea | null, displayWidth: number, displayHeight: number, canvasWidth: number, canvasHeight: number): { readonly rect: Rect; readonly clip: ScreenRect | null };
```

`placeVideo` needs `fitRect` and its `Rect`, which `compositor.ts` exports today: to have no circle of imports, the
two move into `video-place.ts` and `compositor.ts` exports them again under their names, so no importer changes. `Compositor.placeVideo` becomes one call to `placeVideo(this.videoArea, …, this.canvas.width, this.canvas.height)`.

- [ ] **Step 1: Failing tests** in `video-place.test.ts`:

```ts
const whole = { x: 0, y: 0, width: 1, height: 1 };
it('reads an area as the part of the screen it names', () => {
  expect(videoBox({ area: { x: 0.25, y: 0.5, width: 0.5, height: 0.5 }, clip: whole })).toEqual({ x: 0.25, y: 0.5, width: 0.5, height: 0.5 });
  expect(videoBox({ area: { x: NaN, y: Infinity, width: -1, height: NaN }, clip: whole })).toEqual({ x: 0, y: 0, width: 0, height: 0 });
});
it('keeps a clip inside the picture', () => {
  expect(videoClip({ area: whole, clip: { x: -0.5, y: 0.25, width: 2, height: 0.5 } })).toEqual({ x: 0, y: 0.25, width: 1, height: 0.5 });
  expect(wholePicture(videoClip({ area: whole, clip: { x: -1, y: -1, width: 3, height: 3 } }))).toBe(true);
  expect(wholePicture({ x: 0, y: 0.25, width: 1, height: 0.5 })).toBe(false);
});
it('places a picture as the compositor did', () => {
  expect(placeVideo(null, 1920, 1080, 1920, 1080)).toEqual({ rect: { x: 0, y: 0, width: 1920, height: 1080 }, clip: null });
  expect(placeVideo({ area: { x: 0.25, y: 0.5, width: 0.5, height: 0.5 }, clip: whole }, 1920, 1080, 1920, 1080).rect).toEqual({ x: 480, y: 540, width: 960, height: 540 });
  expect(placeVideo({ area: { x: 0.5, y: 0, width: 0.5, height: 0.5 }, clip: whole }, 1920, 1080, 1000, 1000).rect).toEqual({ x: 500, y: 218, width: 500, height: 281 });
  expect(placeVideo({ area: { x: 0, y: 0, width: 0.5, height: 0.5 }, clip: whole }, 1440, 1080, 1920, 1080).rect).toEqual({ x: 120, y: 0, width: 720, height: 540 });
});
```

  The three placed rectangles are the ones `compositor.test.ts`'s "video area" tests expect of `drawImage`.
- [ ] **Step 2:** `npx vitest run packages/engine/src/render/video-place.test.ts`. Expected: FAIL, no such file.
- [ ] **Step 3:** Implement: the body of `Compositor.placeVideo` moved, not rewritten.
- [ ] **Step 4:** **types**, **engine** (`compositor.test.ts` passes untouched), **page** `tests/e2e/bdj-menu.spec.ts`. Expected: pass.
- [ ] **Step 5:** Commit `refactor(engine): where a placed video is drawn, as functions`.

### Task 2: the natives' contract, the app in memory, and the script's side

Not wired in yet: nothing calls it but its tests.

**Files:** Modify `tvos/js/engine-parts.ts`, `tvos/js/engine-host.ts` (`PlayerNatives` extends `StillNatives`),
`tvos/js/fake-natives.ts`. Create `tvos/js/stills.ts`, `tvos/js/stills.test.ts`.

**Interfaces — consumes** `videoBox`, `videoClip`, `wholePicture` (Task 1); `DecodeImage`, `ShownStill`, `VideoArea`,
`ScreenRect` (`@seikou/engine/bdj-types`); `BackgroundStill`, `encodedImageSize` (`@seikou/bdj/background`).
**Produces**, in `engine-parts.ts`, beside `OverlayNatives`:

```ts
/**
 * The app's side of the still a disc's Java puts behind its menu, and of where Java has the video. A kept picture is
 * named by a whole number from 1. Rectangles are parts of the 16:9 screen, 0 to 1. `stillDecode` answers at once; the
 * others set a layer and never wait.
 */
export interface StillNatives {
  /** Decodes a PNG, JPEG or GIF file and keeps its picture: its id, width and height, or null when it is none of them, cannot be decoded or is too large. */
  stillDecode(file: Uint8Array): readonly [id: number, width: number, height: number] | null;
  /** The kept picture `id` is not wanted. One that is on the screen stays there until another is shown or it is hidden. */
  stillFree(id: number): void;
  /** Shows the kept picture `id` under the video, stretched to this rectangle, in place of any other. */
  stillShow(id: number, x: number, y: number, width: number, height: number): void;
  /** No still is shown. */
  stillHide(): void;
  /** The video is fitted, whole, into this rectangle. */
  videoPlace(x: number, y: number, width: number, height: number): void;
  /** The video fills the view again. */
  videoWhole(): void;
}
```

in `fake-natives.ts` (`FakeNatives` gains `stills: FakeStills`; the five calls that are not `stillDecode` are also
pushed to `FakeNatives.calls` as `name arg arg …`, so their order against `vtClear` can be read):

```ts
/** The app's stills in memory, with what a test sets and looks at. */
export interface FakeStills {
  /** The size `stillDecode` answers for a file, null to refuse it; the size in the file's header by default (`encodedImageSize`). */
  sizeOf: (file: Uint8Array) => { readonly width: number; readonly height: number } | null;
  /** The files given to `stillDecode`, oldest first. */
  readonly files: Uint8Array[];
  /** The kept pictures' sizes, by id. */
  readonly kept: Map<number, { readonly width: number; readonly height: number }>;
  /** The still on the screen and its rectangle; null for none. */
  shown: { readonly id: number; readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null;
  /** Where the video was placed; null for the whole view. */
  area: ScreenRect | null;
}
```

The fake throws `no still <id>` from `stillShow` of an id it does not keep, and from `stillFree` of one. Ids count
from 1 and are never used twice.

and in `stills.ts`:

```ts
/** What the engine holds in place of a decoded still: the app keeps the picture. */
export class KeptStill {
  readonly id: number;
  readonly width: number;
  readonly height: number;
  /** Frees the app's picture; a second call does nothing. */
  close(): void;
}
/** What `StillScreen` asks of the app. */
export interface StillHost extends StillNatives {
  vtClear(): void;
}
/** The stills of a disc's Java and the video's place, on the app's layers. */
export class StillScreen {
  constructor(native: StillHost, log: (line: string) => void);
  /** The BD-J provider's `decodeImage`: the app decodes and keeps the picture. Rejects when the app refuses the file. */
  readonly decode: DecodeImage;
  /** The compositor's `setBackground`. */
  setBackground(still: ShownStill | null): void;
  /** The compositor's `setVideoArea`. */
  setVideoArea(area: VideoArea | null): void;
  /** The playlist was torn down: the video's layer may hold its last picture. */
  playlistCleared(): void;
  /** A unit of a stream was handed to the app: the video's layer is that stream's from now on. */
  unitGiven(): void;
  /** A disc has closed: nothing of it stays on the screen or kept. */
  reset(): void;
}
/** `native` with `given` called before each `vtDecode` and `vtKeep`; every other member is `native`'s own. */
export function tellingUnits<N extends Pick<VideoNatives, 'vtDecode'> & Pick<DeinterlaceNatives, 'vtKeep'>>(native: N, given: () => void): N;
```

Decisions:
- `decode` returns `Promise.resolve(new KeptStill(…))` or `Promise.reject(new Error('the app could not decode it'))`; a throw of the native's is a rejection too. The stand-in is given to the engine as `unknown as ImageBitmap`.
- `setBackground`: `still.image` must be a `KeptStill` of this screen that is not closed, else it is treated as null. A rectangle whose width or height is not above 0 hides, as `drawBackground` draws nothing for one.
- `setVideoArea`: `videoPlace(...videoBox(area))`; when `!wholePicture(videoClip(area))`, `log('BD-J: the clip region of the video is not applied')`, once until `reset()`.
- The gone picture: two flags. `open` is true from `unitGiven()` until `playlistCleared()`; `held` is true from `unitGiven()` until this class sends `vtClear()` or `reset()` runs. Whenever a still is shown, `!open` and `held`: `vtClear()`, `held = false`. Checked in `setBackground` and `playlistCleared`.
- `reset()`: `stillHide()` if a still is shown; `stillFree` for every `KeptStill` not closed (each is then closed, so the engine's later `close()` does nothing); `videoWhole()` if an area is set; both flags false; the clip's line may be logged again. It never calls `vtClear`.
- `tellingUnits` is `Object.create(native)` with the two members replaced.

- [ ] **Step 1: Failing tests** in `stills.test.ts`:

```ts
/** A PNG's first 24 bytes: enough for a size. */
function png(width: number, height: number): Uint8Array {
  const b = new Uint8Array(24);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, width);
  new DataView(b.buffer).setUint32(20, height);
  return b;
}
const whole = { x: 0, y: 0, width: 1, height: 1 };
const left = { x: 0, y: 0, width: 0.5, height: 1 };
function setUp() {
  const fake = fakeNatives(fetch);
  const lines: string[] = [];
  const screen = new StillScreen(fake.natives, (line) => void lines.push(line));
  /** The engine's own still over the screen, with room for two 1920×1080 pictures. */
  const still = new BackgroundStill({ decode: screen.decode, onChange: (s) => screen.setBackground(s), onError: (m) => void lines.push(m), maxDecodedBytes: () => 16 * 1024 * 1024 });
  return { fake, lines, screen, still };
}
const turns = async (): Promise<void> => { for (let i = 0; i < 4; i++) await Promise.resolve(); };

it('keeps a decoded still in the app and frees it once', async () => {
  const { fake, screen } = setUp();
  const image = await screen.decode(png(64, 36));
  expect(image).toMatchObject({ width: 64, height: 36 });
  expect([...fake.stills.kept]).toEqual([[1, { width: 64, height: 36 }]]);
  image.close();
  image.close();
  expect(fake.calls).toEqual(['stillFree 1']);
});
it('rejects a file the app refuses', async () => {
  const { fake, screen } = setUp();
  fake.stills.sizeOf = () => null;
  await expect(screen.decode(new Uint8Array(8))).rejects.toThrow('the app could not decode it');
});
it('shows a still where the engine puts it, the next before the last is freed, and hides it on a clear', async () => {
  const { fake, still } = setUp();
  still.show(png(1920, 1080), whole);
  await turns();
  still.show(png(64, 36), left);
  await turns();
  still.clear();
  expect(fake.calls).toEqual(['stillShow 1 0 0 1 1', 'stillShow 2 0 0 0.5 1', 'stillFree 1', 'stillHide', 'stillFree 2']);
  expect(fake.stills.kept.size).toBe(0);
});
it('never decodes a still over the engine’s budget', async () => {
  const { fake, lines, still } = setUp();
  still.show(png(3840, 2160), whole);
  await turns();
  expect(fake.stills.files).toEqual([]);
  expect(lines[0]).toMatch(/over the memory budget/);
});
it('frees a still that was decoded for nothing', async () => {
  const { fake, still } = setUp();
  still.show(png(64, 36), whole);
  still.clear();
  await turns();
  expect(fake.calls).toEqual(['stillFree 1']);
});
it('shows nothing in a rectangle with no width', async () => {
  const { fake, screen } = setUp();
  screen.setBackground({ image: await screen.decode(png(64, 36)), rect: { x: 0, y: 0, width: 0, height: 1 } });
  expect(fake.calls).toEqual(['stillHide']);
});
it('puts the video where Java has it, and says once when a clip is left out', () => {
  const { fake, lines, screen } = setUp();
  screen.setVideoArea({ area: { x: 0.25, y: 0.5, width: 0.5, height: 0.5 }, clip: whole });
  screen.setVideoArea({ area: { x: NaN, y: 0, width: -1, height: 1 }, clip: { x: 0, y: 0.25, width: 1, height: 0.5 } });
  screen.setVideoArea({ area: whole, clip: { x: 0.1, y: 0, width: 0.5, height: 1 } });
  screen.setVideoArea(null);
  expect(fake.calls).toEqual(['videoPlace 0.25 0.5 0.5 0.5', 'videoPlace 0 0 0 1', 'videoPlace 0 0 1 1', 'videoWhole']);
  expect(lines).toEqual(['BD-J: the clip region of the video is not applied']);
});
describe('the last picture of a playlist that has ended', () => {
  const shown = async (screen: StillScreen) => screen.setBackground({ image: await screen.decode(png(64, 36)), rect: whole });
  const clears = (calls: string[]) => calls.filter((c) => c === 'vtClear').length;
  it('goes when the playlist ends under a still, once', async () => {
    const { fake, screen } = setUp();
    screen.unitGiven();
    await shown(screen);
    expect(clears(fake.calls)).toBe(0);
    screen.playlistCleared();
    screen.playlistCleared();
    expect(clears(fake.calls)).toBe(1);
  });
  it('goes when a still comes after the playlist ended', async () => {
    const { fake, screen } = setUp();
    screen.unitGiven();
    screen.playlistCleared();
    expect(clears(fake.calls)).toBe(0);
    await shown(screen);
    expect(fake.calls.at(-1)).toBe('vtClear');
  });
  it('leaves a stream that has begun alone', async () => {
    const { fake, screen } = setUp();
    screen.unitGiven();
    screen.playlistCleared();
    screen.unitGiven();
    await shown(screen);
    expect(clears(fake.calls)).toBe(0);
  });
  it('is never asked for where nothing played, or with no still', async () => {
    const { fake, screen } = setUp();
    await shown(screen);
    screen.playlistCleared();
    screen.setBackground(null);
    screen.unitGiven();
    screen.playlistCleared();
    expect(clears(fake.calls)).toBe(0);
  });
});
it('leaves nothing of a closed disc, and asks nothing where nothing was set', async () => {
  const { fake, screen } = setUp();
  screen.reset();
  expect(fake.calls).toEqual([]);
  const image = await screen.decode(png(64, 36));
  screen.setBackground({ image, rect: whole });
  screen.setVideoArea({ area: left, clip: whole });
  fake.calls.length = 0;
  screen.reset();
  image.close();
  expect(fake.calls).toEqual(['stillHide', 'stillFree 1', 'videoWhole']);
});
it('tells of each unit handed to the app, and passes every call on', () => {
  const { fake } = setUp();
  let given = 0;
  const told = tellingUnits(fake.natives, () => void given++);
  told.vtDecode(new Uint8Array(1), 100, true, false);
  told.vtKeep(new Uint8Array(1), 200, true);
  told.vtClear();
  expect(given).toBe(2);
  expect(fake.deinterlace.decoded).toEqual([100]);
  expect(fake.deinterlace.kept).toEqual([200]);
  expect(fake.calls).toContain('vtClear');
});
```

- [ ] **Step 2:** `npx vitest run tvos/js/stills.test.ts`. Expected: FAIL, no such file.
- [ ] **Step 3:** Implement the contract, the fake, then `stills.ts`.
- [ ] **Step 4:** **types**, **tv**. Expected: pass; no other test of the project changes.
- [ ] **Step 5:** Commit `feat(tvos): what the script asks of the app for a Java menu’s still and the video’s place`.

### Task 3: the app keeps, shows and places

The natives exist after this task and nothing calls them yet.

**Files:** Create `tvos/app/Sources/Player/Still.swift`, `tvos/app/Tests/StillTests.swift`. Modify
`tvos/app/Sources/Player/Video.swift` (`place(in:)`, a new `setArea`, `status()`), `PlayerNatives.swift`
(`installPlayerNatives`), `tvos/app/Tests/NativesTests.swift`, and this plan's Findings.

**Interfaces — produces:**

```swift
/** The still a disc's Java puts behind its menu: the pictures the script has had decoded, by number, and the layer one of them is shown on, under the video's. */
final class StillOut {
    static let shared = StillOut()
    let layer: CALayer
    /** How many pictures are kept. */
    var kept: Int { get }
    /** Decodes a PNG, JPEG or GIF file and keeps its picture, turned as its EXIF orientation says; nil when it is none of them, cannot be decoded or is over 4096×4096. On any thread. */
    func decode(_ file: Data) -> (id: Int, width: Int, height: Int)?
    func free(_ id: Int)
    /** Shows the kept picture `id` in `rect` of the screen rectangle (0 to 1); nothing for an id not kept. */
    func show(_ id: Int, in rect: CGRect)
    func hide()
    /** Forgets every picture and hides the layer: a new script starts with nothing. */
    func reset()
    /** The 16:9 screen rectangle of the player's view. On the main thread, at each layout. */
    func place(in screen: CGRect)
}
/** The part `rect` (0 to 1) of `screen`. */
func part(_ rect: CGRect, of screen: CGRect) -> CGRect

// VideoOut
/** Where the picture goes: `area` (0 to 1) of the 16:9 screen rectangle, the picture fitted into it; nil for the whole view. */
func setArea(_ area: CGRect?)
```

Natives, in `installPlayerNatives`, each a line: `stillDecode` copies the typed array's bytes (`typedArrayBytes`) and
answers `[id, width, height]` or `NSNull()`; `stillFree`, `stillShow`, `stillHide` call `StillOut.shared`;
`videoPlace` and `videoWhole` call `VideoOut.shared.setArea`. `installPlayerNatives` begins with
`StillOut.shared.reset()` and `VideoOut.shared.setArea(nil)`.

Decisions:
- Decoding: `CGImageSourceCreateWithData`; the type must be PNG, JPEG or GIF (`CGImageSourceGetType`); the size from the properties at index 0, refused over 4096×4096; then `CGImageSourceCreateThumbnailAtIndex` with `kCGImageSourceCreateThumbnailFromImageAlways`, `kCGImageSourceCreateThumbnailWithTransform`, `kCGImageSourceShouldCacheImmediately` and `kCGImageSourceThumbnailMaxPixelSize` the longer side, which gives the whole picture decoded and turned. The answer's width and height are the made picture's.
- The pictures are behind a lock; ids count from 1 and are never used twice. Layer changes run on the main thread: at once when already there (the tests), else `DispatchQueue.main.async`, inside a `CATransaction` with actions off.
- The layer: `contentsGravity = .resize`, `actions = ["contents": NSNull()]`, as `Overlay`'s. `show` sets `contents` and remembers the rectangle; `place(in:)` and `show` set `frame = part(rect, of: screen)`.
- `VideoOut.place(in:)`: the still's layer is inserted below the video's layer when the video's is added; the 16:9 rectangle it already computes for the planes is given to `StillOut.shared.place(in:)`; the video's frame is `area.map { part($0, of: screen) } ?? bounds`. `setArea` stores the area and lays out again on the main thread if there is a view. The planes' frames do not change.
- `status()` gains `, \(StillOut.shared.kept) stills kept`.
- `clear()`, `flush()` and `resume()` are not changed, unless finding S2 or S3 says so; then exactly as its "Then" says.

- [ ] **Step 1: Find out** (`StillTests`, the three probes first, on a `PlayerSurface` in a window as `Snapshot.swift` hosts a view): give the video's layer one made 640×480 `CVPixelBuffer` of plain green as a sample marked to display at once, over a red still; snapshot; read a pixel in the middle (S1: green) and one in a bar (S2: red); `flushAndRemoveImage()`, snapshot, the middle again (S3: red). Write what is found in the Findings table, with the simulator's and Xcode's versions. A probe whose answer is "no" turns into the pinned test its row names; with S1 "no" the two others are removed and noted for Task 5.
- [ ] **Step 2: Failing tests** (`StillTests`; files made in the test as `JpegTests` makes them, a 64×36 picture in quarters):

```swift
func testAPngAJpegAndAGifAreKeptAtTheirSize()          // each: (id, 64, 36); ids 1, 2, 3; kept == 3
func testAJpegIsTurnedAsItsOrientationSays()           // orientation 6 on 64×36: width 36, height 64
func testWhatIsNoPictureIsRefused()                    // 16 bytes of text, an empty file, a TIFF made here: nil; kept == 0
func testAPictureTooLargeIsRefused()                   // a 4100×4100 PNG: nil
func testAStillIsShownInItsPartOfTheScreen()           // place(in: 0,0,1920,1080); show(id, in: 0,0,0.5,1): frame 0,0,960,1080, contents the picture
func testTheScreenRectangleMovesTheStill()             // place(in: 0,140,1920,800) after show: frame 0,140,960,800
func testHidingTakesThePictureOffTheLayer()
func testAFreedPictureStaysOnTheLayerUntilHidden()     // show, free: kept == 0, contents not nil; hide: nil
func testAnIdNotKeptShowsNothing()
func testTheStillLiesUnderTheVideoAndThePlanesStayOver() // after VideoOut.place(in:): sublayers are still, video, then the three planes
func testTheVideoIsFittedIntoItsArea()                 // setArea(0.25,0.5,0.5,0.5) in a 1920×1080 view: layer.frame 480,540,960,540; the planes' frames unchanged
func testTheVideoGoesBackToTheWholeView()              // setArea(nil): layer.frame == bounds
func testANewScriptFindsNothing() throws               // decode, show, setArea; installPlayerNatives(JSContext()): kept == 0, contents nil, layer.frame == bounds
```

  `NativesTests` gains `testTheStillsFunctions`: the six names are functions; `stillDecode(new Uint8Array(4))` is
  null; a PNG made in the test, given as a `Uint8Array`, answers an array of three whose last two are its size, and
  `stillShow`, `stillHide`, `stillFree`, `videoPlace(0, 0, 0.5, 1)`, `videoWhole()` raise no exception.
- [ ] **Step 3:** **xcode**, **swift** `StillTests`. Expected: FAIL to build. **Step 4:** Implement.
- [ ] **Step 5:** **swift** (the whole scheme). Expected: pass, the snapshot tests untouched (no still, no area: the player's view draws as before).
- [ ] **Step 6:** Commit `feat(tvos): the app keeps a Java menu’s still and shows it under the video, in its place`.

### Task 4: the engine is given them

This is the commit that turns the feature on.

**Files:** Modify `tvos/js/engine-host.ts` (`createNativeEngine`), `tvos/js/engine-host.test.ts`,
`tvos/js/engine-host-java.test.ts`, `CHANGELOG.md`.

**Interfaces — consumes** `StillScreen`, `tellingUnits` (Task 2), the natives (Task 3). **Produces** no new export. In
`createNativeEngine`:

- `const stills = new StillScreen(native, (line) => native.log(line))`.
- `deps.emit`: `if (event.type === 'playlistCleared') stills.playlistCleared()`.
- `videoCodecApi`: `hardwareVideo` is given `tellingUnits(native, () => stills.unitGiven())` in place of `native`, its other arguments as they are.
- the compositor stand-in gains `setBackground: (still) => stills.setBackground(still)` and `setVideoArea: (area) => stills.setVideoArea(area)`.
- `seikouBdjProvider({ … })` gains `decodeImage: stills.decode`.
- `setOpen(false)` calls `stills.reset()` after the planes are hidden.

- [ ] **Step 1: Failing tests.** In `engine-host-java.test.ts`, the first test's `until` loop becomes a helper both tests use, and:

```ts
/** The still BackgroundXlet shows (tests/bdj/xlets/src/bdjweb/background). */
const STILL = new Uint8Array(readFileSync(new URL('../../tests/bdj/xlets/src/bdjweb/background/bg.png', import.meta.url)));

it('shows the still Java puts behind its film, and takes it away with the disc', async () => {
  const nas = fakeNas(fixtureDiscFiles('disc-bdj-background'));
  const java = javaInProcess();
  close = java.close;
  const fake = fakeNatives(nas.fetch, java.natives);
  const { controller, until } = playing(fake, java, nas); // the engine, the controller and the loop, as the first test sets them up
  controller.openRemote(nas.spec);
  await until(() => fake.stills.shown !== null, 'the still');
  expect(fake.stills.files).toEqual([STILL]);
  expect(fake.stills.shown).toEqual({ id: 1, x: 0, y: 0, width: 0.5, height: 1 });
  expect([...fake.stills.kept]).toEqual([[1, { width: 64, height: 36 }]]);
  await until(() => controller.getSnapshot().currentPlaylistId === '00000' && fake.deinterlace.decoded.length > 3, 'the film over it');
  expect(fake.stills.shown).not.toBeNull();
  expect(fake.calls).not.toContain('vtClear');
  fake.calls.length = 0;
  controller.closeDisc();
  await until(() => fake.stills.kept.size === 0 && fake.calls.includes('hide 0'), 'the close');
  expect(fake.calls.filter((c) => /^(still|video)/.test(c))).toEqual(['stillHide', 'stillFree 1']);
  expect(fake.stills.shown).toBeNull();
  expect(fake.stills.kept.size).toBe(0);
  expect(fake.logged.filter((line) => !line.startsWith('BD-J: '))).toEqual([]);
}, 180_000);
```

  In `engine-host.test.ts`:

```ts
const start = { playlistId: '00000', timeUs: 0, hdmv: null, playback: null };
it('asks nothing of the app for stills or the video’s place on a disc with no Java', async () => {
  const { nas, fake, engine, controller } = await setUp();
  controller.openRemote(nas.spec, undefined, undefined, undefined, start);
  await run(fake, engine, 1000);
  controller.playPlaylist('00001');
  await run(fake, engine, 500);
  const ours = (): string[] => fake.calls.filter((c) => /^(still|video|vtClear)/.test(c));
  expect(ours()).toEqual([]);
  controller.closeDisc();
  await settled(controller);
  // the close's own clear, and no other
  expect(ours()).toEqual(['vtClear']);
  expect(fake.stills.files).toEqual([]);
});
it('puts the video where the compositor is told', async () => {
  const { fake, engine } = await setUp();
  const compositor = engine.deps.createCompositor({} as OffscreenCanvas);
  compositor.setVideoArea?.({ area: { x: 0.25, y: 0.5, width: 0.5, height: 0.5 }, clip: { x: 0, y: 0, width: 1, height: 1 } });
  compositor.setVideoArea?.(null);
  expect(fake.calls).toEqual(['videoPlace 0.25 0.5 0.5 0.5', 'videoWhole']);
});
it('takes the ended playlist’s picture away under a still, once, and never the next one’s', async () => {
  const java = javaInProcess();
  const { nas, fake, engine, controller } = await setUp('disc1', java.natives);
  try {
    controller.openRemote(nas.spec, undefined, undefined, undefined, start);
    await run(fake, engine, 500);
    const image = await engine.deps.bdj!.decodeImage!(STILL);
    engine.deps.createCompositor({} as OffscreenCanvas).setBackground?.({ image, rect: { x: 0, y: 0, width: 1, height: 1 } });
    expect(fake.calls).toEqual(['stillShow 1 0 0 1 1']);
    const before = fake.deinterlace.decoded.length;
    controller.playPlaylist('00001');
    await run(fake, engine, 1000);
    expect(fake.calls.filter((c) => c === 'vtClear')).toEqual(['vtClear']);
    // the next playlist's units went to the app after the clear, and were left alone
    expect(fake.deinterlace.decoded.length).toBeGreaterThan(before + 10);
  } finally {
    java.close();
  }
});
```

  `setUp` takes the Java natives as a second argument (default null) and passes them to `fakeNatives`; `STILL` is read
  as in the other file. The existing test `clears the screen once a disc has closed, and does not play on` is not
  edited and still passes.
- [ ] **Step 2:** `npx vitest run tvos/js/engine-host.test.ts tvos/js/engine-host-java.test.ts`. Expected: FAIL: the still never comes; `setVideoArea` is undefined; no `vtClear`.
- [ ] **Step 3:** Implement the six lines of wiring.
- [ ] **Step 4:** **types**, **tv**, **xcode**, **swift** `NativesTests`. Expected: pass. If the third test's clear comes after a unit of playlist 00001 (the count of units after it does not grow), stop: the order of `playlistCleared` and the next decoder is not what "What the code says" 5 found, and the rule must be read again before anything is changed.
- [ ] **Step 5:** Add under `## Unreleased`, `### Added`, in `CHANGELOG.md`:
  `- **Apple TV, the picture behind a disc's menu:** the Apple TV app now shows the still picture a disc's Java menu puts behind itself, and shows the film in the part of the screen such a menu gives it, as the site does. A menu that stood on black, or had the film playing over all of it, now looks as the disc means it to.`
  Commit `feat(tvos): the still behind a Java menu is shown on the television`.

### Task 5: the documents

**Files:** Modify `tvos/README.md`, `docs/known-issues.md`, `docs/roadmap.md`, `CLAUDE.md`,
`docs/superpowers/specs/2026-12-26-apple-tv-background-stills-design.md` (its status line).

- [ ] **Step 1:** `tvos/README.md`: under "What it does", the sentence on a disc's Java menus gains the still behind them and the film in its window; the line "The still pictures a disc's Java puts behind its menu" leaves "What is not built", and in its place: the clip region of a film a Java menu places (the whole picture is fitted), and a still over 16 MB decoded (a 3840×2160 one). "Layout" names `Still.swift` and `tvos/js/stills.ts`.
- [ ] **Step 2:** `docs/known-issues.md`, the Apple TV section: "Background stills of a disc's Java never show" becomes what is so now: who decides (the engine's `BackgroundStill`; the app decodes and places), what was left out (the clip region, with the log line; no gain under HDR, the still as bright as the menu; the budget; PNG, JPEG and GIF only; decoded on the script's thread), that with a still up the last picture of an ended playlist is removed while without one it stays, what the Findings say the simulator does not show, and that no end-to-end run exists against the NAS stand-in. Then **what only the owner can check on the television**, as a list: a real disc's Java menu with a still behind it (the still is there, in its place, with the menu over it); a menu that plays the film in a window (the film is in the window, the still around it, the proportions right); going back to such a menu after a film (the still, not the film's last frame); a still under an HDR film in a window (the still neither glaring nor grey beside the menu); leaving the app and coming back with a still up (it is still there); stopping the disc and opening another (nothing of the still, and the film fills the screen); whether the sound or the menu stalls at the moment a still appears.
- [ ] **Step 3:** `docs/roadmap.md`: the row "The Apple TV app's picture" loses the stills (with the deinterlacing plan done, the row goes; else it keeps what is left); the stills join what is done, waiting for the owner's check on the television.
- [ ] **Step 4:** `CLAUDE.md`: a row in the table, `| Apple TV background stills (a Java menu's still decoded and kept by the app, shown under the video; the video in the place Java gives it) | \`2026-12-26-apple-tv-background-stills-design.md\` |`.
- [ ] **Step 5:** The spec's status line says it is built. `npx vitest run tests/documentation.test.ts`, **tv**. Expected: pass.
- [ ] **Step 6:** Commit `docs: the stills behind a Java menu in the Apple TV app, and what the television must show`.

---

## Self-review

**The spec's sections, and where each is built.**

| Spec | Task |
|---|---|
| 2 goals: the still where Java put it; the film in its area; not hidden by a dead playlist's picture; gone when the engine says; no pixel in the script | 2, 3, 4; 1, 2, 3; 2, 4; 2, 4; 2 (the natives take a file and answer three numbers) |
| 2 non-goals and anti-goals: no clip; the budget; no rule in Swift; the site unchanged; nothing new for a disc with no still | 2 (the log line); 2 (`never decodes a still over the engine’s budget`); 3 (the natives take ids and rectangles); 1's page test; 4's first test |
| 5.1 the engine | 1 |
| 5.2 the script | 2, 4 |
| 5.3 the app | 3 |
| 5.4 natives | 2, 3 |
| 5.5 HDR and colour | 3 (the file's profile kept), 5 (the owner's list) |
| 6 memory and time | 2 (the budget), 5 (the owner's list) |
| 7 what can go wrong: the bars; a still left; a film that never comes back; a clip; another format; a large still | 3 (S1 to S3); 2, 3, 4; 2, 4; 2; 3; 2, 3 |
| 8 tests | 1; 2, 4; 3 |
| 9 documents | 4 (changelog), 5 |
| 10 calls 1 to 9 | 2, 3; 2, 4; 3; 3; 2; 3, 5; 1; 5; 5 |

**Order.** No task consumes a later one: 1 (engine) → 2 (contract, fake and script on Task 1's functions) → 3 (the app
on the contract) → 4 (wiring on 2 and 3) → 5. The app builds and behaves as before after every commit up to 4: until
then no `decodeImage` is given, so the engine drops every still on arrival as it does today, and nothing calls a new
native.

**Types, across tasks.** A kept picture's id is a whole number from 1 on both sides, never used twice, in
`stillDecode`'s answer, `KeptStill.id`, `stillShow`, `stillFree`, `StillOut` and the fake. Rectangles are four
numbers, `x y width height`, 0 to 1 of the 16:9 screen rectangle, in `ScreenRect`, `videoBox`, `stillShow`,
`videoPlace`, `part(_:of:)` and the fake's call lines. `stillDecode` answers `[id, width, height]` or null in the
contract, the fake and Swift (`NSNull()`). The fake's call lines (`stillShow 1 0 0 0.5 1`, `stillHide`, `stillFree 1`,
`videoPlace 0.25 0.5 0.5 0.5`, `videoWhole`) are written in Task 2 and read in Tasks 2 and 4. The log line
`BD-J: the clip region of the video is not applied` is written in Task 2 and quoted in Task 5.

**What stays open after the last task.** The owner's list in Task 5. The clip region. A still larger than the budget.
Whatever a Finding left to the television.
